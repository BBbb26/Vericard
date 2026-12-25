'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {getImages}=require('../server');
const Compare=require('../comparison');
const project=require('../data/project.json');
const original=require('./legacy-baseline.json');
const images=getImages();
const truth=new Map(project.groups.flatMap(g=>g.imageIds.map(id=>[id,g.id])));
const truePairs=project.groups.reduce((sum,g)=>sum+g.imageIds.length*(g.imageIds.length-1)/2,0);
function metrics(groups){
  const covered=new Set(groups.flat());
  let suggestedPairs=0,correctPairs=0;
  for(const group of groups){
    for(let i=0;i<group.length;i++)for(let j=i+1;j<group.length;j++){
      suggestedPairs++;
      if(truth.has(group[i])&&truth.get(group[i])===truth.get(group[j]))correctPairs++;
    }
  }
  return {groups:groups.length,covered:covered.size,unmatched:images.length-covered.size,
    suggestedPairs,correctPairs,wrongPairs:suggestedPairs-correctPairs,truePairs,
    precision:correctPairs/suggestedPairs,recall:correctPairs/truePairs};
}
const grouped=Compare.groupPackages(images);
const result={
  images:images.length,referenceGroups:project.groups.length,
  old:metrics(original.comparisonGroups.map(g=>g.imageIds)),
  revised:metrics(grouped.groups.map(g=>g.map(i=>i.id))),
  unmatched:grouped.unmatched.map(i=>({imageId:i.id,reason:grouped.reasons[i.id]?.reason})),
};
module.exports=result;
if(require.main===module){
  fs.writeFileSync(path.join(__dirname,'phase2-grouping-results.json'),JSON.stringify(result,null,2));
  console.log({images:result.images,referenceGroups:result.referenceGroups,old:result.old,revised:result.revised});
}
