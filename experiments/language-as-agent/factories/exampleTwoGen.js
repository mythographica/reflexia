'use strict';
// Locally approved two-generation example factory.
// Bootstrap awaits new this[name](data). The constructed child then defines its
// own successor type and immediately awaits its own child via new this['Gen2'].
const {getProps} = require('mnemonica');

const definedSuccessors = new WeakSet();

module.exports = async function exampleTwoGen(data) {
  const input = data && typeof data === 'object' ? data : {};
  const value = typeof input.value === 'number' ? input.value : 0;
  this.generation = 1;
  this.value = value;

  const SelfType = getProps(this).__type__;
  if (!definedSuccessors.has(SelfType)) {
    definedSuccessors.add(SelfType);
    SelfType.define('Gen2', async function successor(data2) {
      this.parentValue = this.value; // inherited from parent instance before shadowing
      this.generation = 2;
      this.value = data2 && typeof data2.nextValue === 'number' ? data2.nextValue : 0;
      return this;
    });
  }
  const successor = await new this['Gen2']({nextValue: value + 100});
  this.next = successor;
  this.summary = 'gen1 value ' + value + ' -> gen2 value ' + successor.value;
  return this;
};
