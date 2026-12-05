import fs from 'node:fs';import {dreamPrompt} from '../../../../server/dream.ts';
const input={agent:{name:'__AGENT__'},soul:'',memory:[],digest:{items:[]}};
const prompt=dreamPrompt(input),cut=prompt.indexOf('\n\nsoul.md:');
const data=prompt.slice(0,cut)+'\n',file='rust/podcode-core/src/dreams/prompt-rules.txt';
if(process.argv.includes('--check')){if(fs.readFileSync(file,'utf8')!==data)throw Error('Dream rules changed');}else fs.writeFileSync(file,data);
