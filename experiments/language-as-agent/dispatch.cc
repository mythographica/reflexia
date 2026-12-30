#include <node_api.h>
#include <cmath>
#include <limits>

// This runs synchronously on the owning Node thread. No JS handles escape.
#define OK(expr) do { if ((expr) != napi_ok) { \
  bool pending = false; napi_is_exception_pending(env, &pending); \
  if (!pending) napi_throw_error(env, nullptr, #expr); return nullptr; } } while(0)
static napi_value invalid(napi_env env, const char* message) {
  napi_throw_type_error(env, nullptr, message);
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
NAPI_MODULE_INIT() {
  napi_value fn;
  OK(napi_create_function(env,"dispatch",NAPI_AUTO_LENGTH,dispatch,nullptr,&fn));
  return fn;
}
