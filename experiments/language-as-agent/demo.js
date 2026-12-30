'use strict';
const {createAgent} = require('./');
const log = (...values)=>values.map((v,i)=>'step='+i+' rss='+v).join('\n');
const growth = {
  examples:[[log(0,4,10),10]],
  checks:[[log(12,21,15),3],[log(100,50,40),-60]]
};
const peak = {
  examples:[[log(0,4,10),6]],
  checks:[[log(12,21,15),9],[log(100,50,40),-10]]
};
async function demo() {
  const agent = createAgent();
  const original = agent.self;
  const sample = log(300,360,340,390);
  console.log('Initial vocabulary',agent.describe().graph);
  await original.act(async function () {
    console.log('Growth present?', 'growth' in this.tools);
    console.log('Net growth',await this.tools.growth(sample,growth));
    console.log('Largest signed step',await this.tools.peakStep(sample,peak));
    console.log('Growth on new data',await this.tools.growth(log(25,1,17)));
  });
  console.log('Original still lacks growth?', original.growth === undefined);
  console.dir(agent.describe(),{depth:null});
}
if (require.main===module) demo().catch(e=>{console.error(e);process.exitCode=1;});
module.exports = {log,growth,peak};
