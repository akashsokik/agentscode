import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {discoverCommands,commandBody} from '../../../../server/skills.ts';
export function skillCases(){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'podcode-skills-oracle-'));
  const files={
    'project/.claude/skills/review/SKILL.md':'---\nname: ignored-by-claude\ndescription: Project wins\nargument-hint: <file>\n---\nReview body',
    'home/.claude/skills/review/SKILL.md':'Personal shadowed',
    'project/.claude/skills/_hidden/SKILL.md':'Hidden',
    'project/.claude/skills/no/SKILL.md':'---\nuser-invocable: false\n---\nNo',
    'project/.claude/commands/review.md':'Command shadowed by skill',
    'project/.claude/commands/folder/test.md':'# Test command\nMore',
    'project/.claude/commands/_partial.md':'Not a command',
    'project/.claude/commands/a/b/c/at-limit.md':'Depth 3',
    'project/.claude/commands/a/b/c/d/too-deep.md':'Depth 4',
    'project/.codex/skills/nested/group/task/SKILL.md':'---\nname: codex-name\ndescription: >-\n  Folded\n  description\n---\nCodex body',
    'project/.codex/skills/d0/d1/d2/d3/SKILL.md':'Depth 3',
    'project/.codex/skills/d0/d1/d2/d3/d4/SKILL.md':'Depth 4 is not discovered',
    'project/.agents/skills/agent-skill/SKILL.md':'## Agent skill',
    'home/.agents/skills/personal/SKILL.md':'Personal',
    'project/.orca/skills/orca/SKILL.md':'Orca',
    'home/.config/orcacode/skills/local/SKILL.md':'Local',
    'plugin/skills/deploy/SKILL.md':'Plugin skill',
    'plugin/commands/ship.md':'Plugin command',
    'plugin-other/commands/excluded.md':'Project install loses to user install',
    'home/.claude/settings.json':JSON.stringify({enabledPlugins:{'plug@market':true,'disabled@market':true}}),
    'project/.claude/settings.json':JSON.stringify({enabledPlugins:{'disabled@market':false}}),
    'project/.claude/settings.local.json':JSON.stringify({enabledPlugins:{'plug@market':true}}),
    'home/.claude/plugins/installed_plugins.json':JSON.stringify({plugins:{'plug@market':[{scope:'project',projectPath:'$ROOT/project',installPath:'$ROOT/plugin-other'},{scope:'user',installPath:'$ROOT/plugin'}],'disabled@market':[{scope:'user',installPath:'$ROOT/plugin-other'}]}}),
  };
  const links={'project/.claude/commands/link.md':'folder/test.md','project/.agents/skills/linked':'agent-skill','project/.codex/skills/loop':'.'};
  const normalize=v=>JSON.parse(JSON.stringify(v).replaceAll(root,'$ROOT'));
  try{
    for(const [name,text] of Object.entries(files)){const file=path.join(root,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text.replaceAll('$ROOT',root));}
    for(const [name,target] of Object.entries(links))fs.symlinkSync(target,path.join(root,name));
    const expected={};for(const engine of ['claude','codex','orcacode','antigravity']){const commands=discoverCommands(engine,path.join(root,'project'),path.join(root,'home'));expected[engine]=normalize(commands.map(command=>({command,body:commandBody(command)})));}
    return {files,links,expected};
  }finally{fs.rmSync(root,{recursive:true,force:true});}
}
