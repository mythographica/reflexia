#include <node_api.h>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <limits>
#include <map>
#include <memory>
#include <string>
#include <utility>
#include <vector>

// This runs synchronously on the owning Node thread. No JS handles escape.
#define OK(expr) do { if ((expr) != napi_ok) { \
  bool pending = false; napi_is_exception_pending(env, &pending); \
  if (!pending) { napi_throw_error(env, nullptr, #expr); } return nullptr; } } while(0)

#define CHECK_OK(expr) do { if ((expr) != napi_ok) return false; } while(0)

static napi_value invalid(napi_env env, const char* message) {
  bool pending = false;
  napi_is_exception_pending(env, &pending);
  if (!pending) napi_throw_type_error(env, nullptr, message);
  return nullptr;
}

static napi_value rangeFail(napi_env env, const std::string& message) {
  bool pending = false;
  napi_is_exception_pending(env, &pending);
  if (!pending) napi_throw_range_error(env, nullptr, message.c_str());
  return nullptr;
}

static napi_value dispatch(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3];
  OK(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr));
  if (argc != 3) return invalid(env, "Expected receiver, scores, actions");
  napi_valuetype type;
  OK(napi_typeof(env, args[0], &type));
  if (type != napi_object) return invalid(env, "Expected a live object");
  bool typed, array;
  OK(napi_is_typedarray(env,args[1],&typed));
  OK(napi_is_array(env,args[2],&array));
  if (!typed || !array) return invalid(env,"Expected Float32Array and Array");
  uint32_t count;
  OK(napi_get_array_length(env,args[2],&count));
  napi_typedarray_type dtype;
  size_t n;
  void* data;
  OK(napi_get_typedarray_info(env,args[1],&dtype,&n,&data,nullptr,nullptr));
  if (dtype != napi_float32_array || !n || n != count || !data)
    return invalid(env,"One float32 score per action required");
  auto scores = static_cast<const float*>(data);
  float best = -std::numeric_limits<float>::infinity();
  uint32_t winner = 0;
  bool tied = false;
  for (uint32_t i=0; i<count; i++) {
    float x = scores[i];
    if (std::isnan(x) || x == INFINITY) return invalid(env,"Invalid score");
    if (x > best) { best=x; winner=i; tied=false; }
    else if (x == best) tied=true;
  }
  if (!std::isfinite(best) || tied) return invalid(env,"No unique available action");
  napi_value fn, result;
  OK(napi_get_element(env,args[2],winner,&fn));
  OK(napi_typeof(env,fn,&type));
  if (type != napi_function) return invalid(env,"Selected slot is not callable");
  OK(napi_call_function(env,args[0],fn,0,nullptr,&result));
  return result;
}

// ---------------------------------------------------------------------------
// Native graph constructors: model invents a name + typed operation graph.
// C++ builds a real JS function via napi_create_function whose callback runs
// the precompiled graph and writes onto this via napi_set_named_property, then
// registers it through Mnemonica's .define(name, fn) via napi_call_function.
// No JS source is generated, parsed or compiled for the handler itself.
// ---------------------------------------------------------------------------

static thread_local napi_env t_env = nullptr;
static thread_local bool t_hookInstalled = false;

struct NativeTypeEntry {
  napi_ref fnRef = nullptr;      // strong persistent ref to native JS fn
  std::string field;             // output field written on this
};

static thread_local std::map<std::string, NativeTypeEntry> t_nativeTypes;

static void cleanupNativeTypes(void*) {
  if (!t_env) return;
  for (auto& kv : t_nativeTypes) {
    if (kv.second.fnRef) napi_delete_reference(t_env, kv.second.fnRef);
    kv.second.fnRef = nullptr;
  }
  t_nativeTypes.clear();
}

static bool isIdentChar(char c, bool first) {
  if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == '$') return true;
  if (!first && c >= '0' && c <= '9') return true;
  return false;
}

static bool validIdent(const std::string& s) {
  if (s.empty() || s.size() > 64 || !isIdentChar(s[0], true)) return false;
  for (size_t i = 1; i < s.size(); i++) if (!isIdentChar(s[i], false)) return false;
  return s != "then" && s != "constructor" && s != "prototype" && s != "__proto__";
}

static bool validFieldName(const std::string& s) {
  return validIdent(s) && s[0] >= 'a' && s[0] <= 'z';
}

static bool getStringProp(napi_env env, napi_value obj, const char* key, std::string& out, bool& present) {
  bool has = false;
  CHECK_OK(napi_has_named_property(env, obj, key, &has));
  present = has;
  if (!has) { out.clear(); return true; }
  napi_value val;
  CHECK_OK(napi_get_named_property(env, obj, key, &val));
  napi_valuetype t;
  CHECK_OK(napi_typeof(env, val, &t));
  if (t != napi_string) return false;
  size_t len = 0;
  CHECK_OK(napi_get_value_string_utf8(env, val, nullptr, 0, &len));
  if (len > 4096) return false;
  std::vector<char> buf(len + 2, 0);
  size_t copied = 0;
  CHECK_OK(napi_get_value_string_utf8(env, val, buf.data(), buf.size(), &copied));
  out.assign(buf.data(), copied);
  return true;
}

static bool getChildNodeProp(napi_env env, napi_value obj, const char* key, napi_value* out, bool& present) {
  bool has = false;
  CHECK_OK(napi_has_named_property(env, obj, key, &has));
  present = has;
  if (!has) { *out = nullptr; return true; }
  CHECK_OK(napi_get_named_property(env, obj, key, out));
  return true;
}

enum NodeKind { N_ARG, N_CONST, N_MAX, N_MIN, N_SUM, N_ADD, N_SUB, N_MUL, N_DIV, N_REF };

struct Node {
  NodeKind kind = N_CONST;
  uint32_t index = 0;
  double value = 0;
  std::unique_ptr<Node> a, b;
  std::vector<std::unique_ptr<Node>> args; // ref call arguments
  std::string refTarget;                  // resolved fullPath in t_nativeTypes
  std::string pickField;                  // field to read from target this
};

struct GraphData {
  std::unique_ptr<Node> root;
  std::string field;
  std::string fullPath;
};

static bool parseNode(napi_env env, napi_value spec, std::unique_ptr<Node>& out, size_t& budget, int depth, std::string& err) {
  if (++budget > 512 || depth > 32) { err = "Native graph node budget or depth exceeded"; return false; }
  bool isArr = false;
  napi_is_array(env, spec, &isArr);
  if (isArr) { err = "Graph node must be an object, not an array"; return false; }
  napi_valuetype vt;
  if (napi_typeof(env, spec, &vt) != napi_ok || (vt != napi_object && vt != napi_function)) {
    err = "Graph node must be an object"; return false;
  }
  std::string op;
  bool hasOp = false;
  if (!getStringProp(env, spec, "op", op, hasOp) || !hasOp) { err = "Graph node missing string op"; return false; }

  std::unique_ptr<Node> node = std::make_unique<Node>();

  if (op == "arg") {
    napi_value iv; bool hasI = false;
    if (!getChildNodeProp(env, spec, "index", &iv, hasI) || !hasI) { err = "arg node missing index"; return false; }
    double idx = 0;
    if (napi_get_value_double(env, iv, &idx) != napi_ok || idx < 0 || idx > 15 || std::floor(idx) != idx) {
      err = "arg index must be integer in [0, 15]"; return false;
    }
    node->kind = N_ARG; node->index = static_cast<uint32_t>(idx);
  } else if (op == "const") {
    napi_value cv; bool hasC = false;
    if (!getChildNodeProp(env, spec, "value", &cv, hasC) || !hasC) { err = "const node missing value"; return false; }
    double v = 0;
    if (napi_get_value_double(env, cv, &v) != napi_ok || !std::isfinite(v)) { err = "const value must be finite number"; return false; }
    node->kind = N_CONST; node->value = v;
  } else if (op == "max" || op == "min" || op == "sum") {
    napi_value of; bool hasOf = false;
    if (!getChildNodeProp(env, spec, "of", &of, hasOf) || !hasOf) { err = op + " node missing of"; return false; }
    std::unique_ptr<Node> child;
    if (!parseNode(env, of, child, budget, depth + 1, err)) return false;
    node->kind = op == "max" ? N_MAX : (op == "min" ? N_MIN : N_SUM);
    node->a = std::move(child);
  } else if (op == "add" || op == "sub" || op == "mul" || op == "div") {
    napi_value av, bv; bool ha = false, hb = false;
    if (!getChildNodeProp(env, spec, "a", &av, ha) || !ha || !getChildNodeProp(env, spec, "b", &bv, hb) || !hb) {
      err = op + " node requires a and b"; return false;
    }
    std::unique_ptr<Node> ca, cb;
    if (!parseNode(env, av, ca, budget, depth + 1, err)) return false;
    if (!parseNode(env, bv, cb, budget, depth + 1, err)) return false;
    node->kind = op == "add" ? N_ADD : (op == "sub" ? N_SUB : (op == "mul" ? N_MUL : N_DIV));
    node->a = std::move(ca); node->b = std::move(cb);
  } else if (op == "ref") {
    std::string typeName;
    bool hasT = false;
    if (!getStringProp(env, spec, "type", typeName, hasT) || !hasT || typeName.empty()) { err = "ref node missing type"; return false; }
    auto it = t_nativeTypes.find(typeName);
    if (it == t_nativeTypes.end()) { err = "ref target native type not found: " + typeName; return false; }
    node->kind = N_REF;
    node->refTarget = typeName;
    std::string pick;
    bool hasPick = false;
    if (!getStringProp(env, spec, "pick", pick, hasPick)) { err = "ref pick must be string"; return false; }
    node->pickField = hasPick ? pick : it->second.field;
    if (!validFieldName(node->pickField)) { err = "Invalid ref pick field"; return false; }
    napi_value argsVal; bool hasArgs = false;
    if (!getChildNodeProp(env, spec, "args", &argsVal, hasArgs)) { err = "ref args invalid"; return false; }
    if (hasArgs) {
      bool arr = false;
      if (napi_is_array(env, argsVal, &arr) != napi_ok || !arr) { err = "ref args must be array"; return false; }
      uint32_t len = 0;
      if (napi_get_array_length(env, argsVal, &len) != napi_ok || len > 16) { err = "ref args length must be <= 16"; return false; }
      for (uint32_t i = 0; i < len; i++) {
        napi_value el;
        if (napi_get_element(env, argsVal, i, &el) != napi_ok) return false;
        std::unique_ptr<Node> child;
        if (!parseNode(env, el, child, budget, depth + 1, err)) return false;
        node->args.push_back(std::move(child));
      }
    }
  } else {
    err = "Unsupported graph op: " + op;
    return false;
  }
  out = std::move(node);
  return true;
}

struct EvalVal {
  bool isArr = false;
  double num = 0;
  std::vector<double> arr;
};

static bool readArgVal(napi_env env, napi_value v, EvalVal& out, std::string& err) {
  napi_valuetype t;
  CHECK_OK(napi_typeof(env, v, &t));
  if (t == napi_number) {
    double d = 0;
    CHECK_OK(napi_get_value_double(env, v, &d));
    if (!std::isfinite(d)) { err = "Argument contains non-finite number"; return false; }
    out.isArr = false; out.num = d;
    return true;
  }
  if (t == napi_object) {
    bool arr = false;
    CHECK_OK(napi_is_array(env, v, &arr));
    if (arr) {
      uint32_t len = 0;
      CHECK_OK(napi_get_array_length(env, v, &len));
      if (len > 65536) { err = "Input array too large"; return false; }
      out.isArr = true;
      out.arr.reserve(len);
      for (uint32_t i = 0; i < len; i++) {
        napi_value el;
        CHECK_OK(napi_get_element(env, v, i, &el));
        napi_valuetype et;
        CHECK_OK(napi_typeof(env, el, &et));
        if (et != napi_number) { err = "Input array must contain only numbers"; return false; }
        double d = 0;
        CHECK_OK(napi_get_value_double(env, el, &d));
        if (!std::isfinite(d)) { err = "Input array contains non-finite number"; return false; }
        out.arr.push_back(d);
      }
      return true;
    }
  }
  err = "Expected number or numeric array input";
  return false;
}

static bool evalNode(napi_env env, const Node* n, size_t argc, napi_value* argv, EvalVal& out, std::string& err, int depth) {
  if (depth > 32) { err = "Graph evaluation depth exceeded"; return false; }
  switch (n->kind) {
    case N_ARG: {
      if (n->index >= argc || !argv[n->index]) { err = "Missing constructor arg at index " + std::to_string(n->index); return false; }
      return readArgVal(env, argv[n->index], out, err);
    }
    case N_CONST:
      out.isArr = false; out.num = n->value; return true;
    case N_MAX: case N_MIN: case N_SUM: {
      EvalVal v;
      if (!evalNode(env, n->a.get(), argc, argv, v, err, depth + 1)) return false;
      if (!v.isArr) v.arr.push_back(v.num);
      if (n->kind != N_SUM && v.arr.empty()) { err = "max/min requires non-empty numeric array"; return false; }
      if (n->kind == N_SUM) {
        double s = 0; for (double x : v.arr) s += x;
        out.isArr = false; out.num = s;
      } else {
        double best = v.arr[0];
        for (size_t i = 1; i < v.arr.size(); i++) {
          if (n->kind == N_MAX ? v.arr[i] > best : v.arr[i] < best) best = v.arr[i];
        }
        out.isArr = false; out.num = best;
      }
      return std::isfinite(out.num) || (err = "Non-finite aggregate result", false);
    }
    case N_ADD: case N_SUB: case N_MUL: case N_DIV: {
      EvalVal va, vb;
      if (!evalNode(env, n->a.get(), argc, argv, va, err, depth + 1)) return false;
      if (!evalNode(env, n->b.get(), argc, argv, vb, err, depth + 1)) return false;
      if (va.isArr || vb.isArr) { err = "Arithmetic op a/b operands must be scalars"; return false; }
      double r = 0;
      if (n->kind == N_ADD) r = va.num + vb.num;
      else if (n->kind == N_SUB) r = va.num - vb.num;
      else if (n->kind == N_MUL) r = va.num * vb.num;
      else {
        if (vb.num == 0.0) { err = "Division by zero in native graph"; return false; }
        r = va.num / vb.num;
      }
      if (!std::isfinite(r)) { err = "Non-finite arithmetic result"; return false; }
      out.isArr = false; out.num = r;
      return true;
    }
    case N_REF: {
      auto it = t_nativeTypes.find(n->refTarget);
      if (it == t_nativeTypes.end() || !it->second.fnRef) { err = "ref target missing at runtime: " + n->refTarget; return false; }
      std::vector<EvalVal> evs(n->args.size());
      for (size_t i = 0; i < n->args.size(); i++) {
        if (!evalNode(env, n->args[i].get(), argc, argv, evs[i], err, depth + 1)) return false;
      }
      std::vector<napi_value> jsArgs(n->args.size(), nullptr);
      for (size_t i = 0; i < n->args.size(); i++) {
        if (evs[i].isArr) {
          CHECK_OK(napi_create_array_with_length(env, evs[i].arr.size(), &jsArgs[i]));
          for (size_t j = 0; j < evs[i].arr.size(); j++) {
            napi_value dv;
            CHECK_OK(napi_create_double(env, evs[i].arr[j], &dv));
            CHECK_OK(napi_set_element(env, jsArgs[i], static_cast<uint32_t>(j), dv));
          }
        } else {
          CHECK_OK(napi_create_double(env, evs[i].num, &jsArgs[i]));
        }
      }
      napi_value tmpThis, targetFn, callOut;
      CHECK_OK(napi_create_object(env, &tmpThis));
      CHECK_OK(napi_get_reference_value(env, it->second.fnRef, &targetFn));
      if (napi_call_function(env, tmpThis, targetFn, jsArgs.size(), jsArgs.empty() ? nullptr : jsArgs.data(), &callOut) != napi_ok) {
        return false; // pending exception preserved by caller
      }
      napi_value prop;
      CHECK_OK(napi_get_named_property(env, tmpThis, n->pickField.c_str(), &prop));
      napi_valuetype pt;
      CHECK_OK(napi_typeof(env, prop, &pt));
      if (pt != napi_number) { err = "ref target field is not numeric: " + n->pickField; return false; }
      double pv = 0;
      CHECK_OK(napi_get_value_double(env, prop, &pv));
      if (!std::isfinite(pv)) { err = "ref produced non-finite value"; return false; }
      out.isArr = false; out.num = pv;
      return true;
    }
  }
  err = "Unknown graph node kind";
  return false;
}

static napi_value executeGraph(napi_env env, napi_callback_info info) {
  void* dataPtr = nullptr;
  size_t argc = 16;
  napi_value argv[16];
  napi_value thisArg = nullptr;
  napi_status st = napi_get_cb_info(env, info, &argc, argv, &thisArg, &dataPtr);
  if (st != napi_ok || !dataPtr) {
    bool pending = false; napi_is_exception_pending(env, &pending);
    if (!pending) napi_throw_error(env, nullptr, "native graph callback missing data");
    return nullptr;
  }
  GraphData* gd = static_cast<GraphData*>(dataPtr);
  napi_valuetype tt;
  if (napi_typeof(env, thisArg, &tt) != napi_ok || tt != napi_object) return invalid(env, "native graph constructor called without object this");
  EvalVal res;
  std::string err;
  if (!evalNode(env, gd->root.get(), argc, argv, res, err, 0) || res.isArr) {
    return rangeFail(env, err.empty() ? "Graph root must produce scalar number" : err);
  }
  napi_value outNum;
  if (napi_create_double(env, res.num, &outNum) != napi_ok) {
    bool pending = false; napi_is_exception_pending(env, &pending);
    if (!pending) napi_throw_error(env, nullptr, "napi_create_double failed");
    return nullptr;
  }
  if (napi_set_named_property(env, thisArg, gd->field.c_str(), outNum) != napi_ok) {
    bool pending = false; napi_is_exception_pending(env, &pending);
    if (!pending) napi_throw_error(env, nullptr, "napi_set_named_property failed");
    return nullptr;
  }
  napi_value undef;
  if (napi_get_undefined(env, &undef) != napi_ok) return nullptr;
  return undef;
}

static void finalizeGraph(napi_env, void* finalize_data, void*) {
  delete static_cast<GraphData*>(finalize_data);
}

// addon.defineGraph(parentType, name, graphSpecOrJson, field?, parentPath?)
// -> { type, path, name, field } where type is Mnemonica's defined constructor.
static napi_value defineGraph(napi_env env, napi_callback_info info) {
  size_t argc = 5;
  napi_value args[5];
  OK(napi_get_cb_info(env, info, &argc, args, nullptr, nullptr));
  if (argc < 3) return invalid(env, "defineGraph expects (parentType, name, graphSpec, field?, parentPath?)");

  t_env = env;
  if (!t_hookInstalled) {
    OK(napi_add_env_cleanup_hook(env, cleanupNativeTypes, nullptr));
    t_hookInstalled = true;
  }

  napi_valuetype ptType;
  OK(napi_typeof(env, args[0], &ptType));
  if (ptType != napi_function && ptType != napi_object) return invalid(env, "parentType must be a Mnemonica type constructor");

  napi_valuetype ntType;
  OK(napi_typeof(env, args[1], &ntType));
  if (ntType != napi_string) return invalid(env, "name must be string");
  size_t nlen = 0;
  OK(napi_get_value_string_utf8(env, args[1], nullptr, 0, &nlen));
  if (!nlen || nlen > 64) return invalid(env, "Invalid type name length");
  std::vector<char> nbuf(nlen + 2, 0);
  size_t ncopied = 0;
  OK(napi_get_value_string_utf8(env, args[1], nbuf.data(), nbuf.size(), &ncopied));
  std::string name(nbuf.data(), ncopied);
  if (!validIdent(name)) return invalid(env, "Invalid type name identifier");

  // graphSpec may be JS object or JSON string (decoded once via V8 JSON, no JS source)
  napi_value spec = args[2];
  napi_valuetype specType;
  OK(napi_typeof(env, spec, &specType));
  if (specType == napi_string) {
    napi_value globalObj, jsonObj, parseFn, parsed = nullptr;
    OK(napi_get_global(env, &globalObj));
    OK(napi_get_named_property(env, globalObj, "JSON", &jsonObj));
    OK(napi_get_named_property(env, jsonObj, "parse", &parseFn));
    OK(napi_call_function(env, jsonObj, parseFn, 1, &spec, &parsed));
    spec = parsed;
  } else if (specType != napi_object) {
    return invalid(env, "graphSpec must be an object or JSON string");
  }

  std::string field;
  bool hasField = false;
  if (argc >= 4) {
    napi_valuetype ft;
    OK(napi_typeof(env, args[3], &ft));
    if (ft == napi_string) {
      size_t flen = 0;
      OK(napi_get_value_string_utf8(env, args[3], nullptr, 0, &flen));
      if (flen > 64) return invalid(env, "field too long");
      std::vector<char> fbuf(flen + 2, 0);
      size_t fc = 0;
      OK(napi_get_value_string_utf8(env, args[3], fbuf.data(), fbuf.size(), &fc));
      field.assign(fbuf.data(), fc);
      hasField = true;
    } else if (ft != napi_undefined && ft != napi_null) {
      return invalid(env, "field must be string");
    }
  }
  if (!hasField) {
    field = name;
    field[0] = static_cast<char>(std::tolower(static_cast<unsigned char>(field[0])));
  }
  if (!validFieldName(field)) return invalid(env, "Invalid output field name");

  std::string parentPath;
  if (argc >= 5) {
    napi_valuetype ppt;
    OK(napi_typeof(env, args[4], &ppt));
    if (ppt == napi_string) {
      size_t plen = 0;
      OK(napi_get_value_string_utf8(env, args[4], nullptr, 0, &plen));
      if (plen > 512) return invalid(env, "parentPath too long");
      std::vector<char> pbuf(plen + 2, 0);
      size_t pc = 0;
      OK(napi_get_value_string_utf8(env, args[4], pbuf.data(), pbuf.size(), &pc));
      parentPath.assign(pbuf.data(), pc);
    } else if (ppt != napi_undefined && ppt != napi_null) {
      return invalid(env, "parentPath must be string");
    }
  }
  const std::string fullPath = parentPath.empty() ? name : parentPath + "." + name;
  if (t_nativeTypes.find(fullPath) != t_nativeTypes.end()) {
    return invalid(env, (std::string("Native graph type already defined: ") + fullPath).c_str());
  }

  // Validate and compile graph BEFORE any V8/Mnemonica side effects.
  std::unique_ptr<GraphData> gd = std::make_unique<GraphData>();
  gd->field = field;
  gd->fullPath = fullPath;
  size_t budget = 0;
  std::string perr;
  if (!parseNode(env, spec, gd->root, budget, 0, perr)) {
    return invalid(env, perr.c_str());
  }

  // 1. Real JS function with precompiled C++ callback + native graph data.
  napi_value fn = nullptr;
  OK(napi_create_function(env, name.c_str(), NAPI_AUTO_LENGTH, executeGraph, gd.get(), &fn));
  OK(napi_add_finalizer(env, fn, gd.get(), finalizeGraph, nullptr, nullptr));
  GraphData* rawGd = gd.release(); // owned by finalizer now
  (void)rawGd;

  // 2. Real V8 string name.
  napi_value nameStr = nullptr;
  OK(napi_create_string_utf8(env, name.c_str(), name.size(), &nameStr));

  // 3. Call Mnemonica receiver's .define(nameStr, fn) via napi_call_function.
  napi_value defineFn = nullptr;
  OK(napi_get_named_property(env, args[0], "define", &defineFn));
  napi_valuetype dft;
  OK(napi_typeof(env, defineFn, &dft));
  if (dft != napi_function) return invalid(env, "parentType.define is not callable");

  napi_value callArgs[2] = {nameStr, fn};
  napi_value typeResult = nullptr;
  // OK preserves pending exceptions thrown by Mnemonica itself.
  OK(napi_call_function(env, args[0], defineFn, 2, callArgs, &typeResult));

  // 4. Persist native fn reference for ref-by-name composition.
  napi_ref fnRef = nullptr;
  OK(napi_create_reference(env, fn, 1, &fnRef));
  t_nativeTypes[fullPath] = {fnRef, field};

  napi_value outObj, pathVal, nameVal, fieldVal, typeVal;
  OK(napi_create_object(env, &outObj));
  OK(napi_create_string_utf8(env, fullPath.c_str(), fullPath.size(), &pathVal));
  OK(napi_create_string_utf8(env, field.c_str(), field.size(), &fieldVal));
  typeVal = typeResult;
  nameVal = nameStr;
  OK(napi_set_named_property(env, outObj, "type", typeVal));
  OK(napi_set_named_property(env, outObj, "path", pathVal));
  OK(napi_set_named_property(env, outObj, "name", nameVal));
  OK(napi_set_named_property(env, outObj, "field", fieldVal));
  return outObj;
}

static napi_value listGraphs(napi_env env, napi_callback_info) {
  napi_value arr;
  OK(napi_create_array_with_length(env, t_nativeTypes.size(), &arr));
  uint32_t i = 0;
  for (const auto& kv : t_nativeTypes) {
    napi_value o, p, f;
    OK(napi_create_object(env, &o));
    OK(napi_create_string_utf8(env, kv.first.c_str(), kv.first.size(), &p));
    OK(napi_create_string_utf8(env, kv.second.field.c_str(), kv.second.field.size(), &f));
    OK(napi_set_named_property(env, o, "path", p));
    OK(napi_set_named_property(env, o, "field", f));
    OK(napi_set_element(env, arr, i++, o));
  }
  return arr;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  OK(napi_create_function(env,"dispatch",NAPI_AUTO_LENGTH,dispatch,nullptr,&fn));
  // Module export stays the callable dispatch function (backwards compatible
  // with native.js and k185.js), with graph constructors attached on it.
  napi_value defineFn, listFn;
  OK(napi_create_function(env,"defineGraph",NAPI_AUTO_LENGTH,defineGraph,nullptr,&defineFn));
  OK(napi_create_function(env,"listGraphs",NAPI_AUTO_LENGTH,listGraphs,nullptr,&listFn));
  OK(napi_set_named_property(env,fn,"dispatch",fn));
  OK(napi_set_named_property(env,fn,"defineGraph",defineFn));
  OK(napi_set_named_property(env,fn,"listGraphs",listFn));
  return fn;
}
