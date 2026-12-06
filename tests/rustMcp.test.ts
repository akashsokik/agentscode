import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { podcodeMcpBinaryPath, rustMcpEnabled, commsMcpConfig } from '../server/comms/tools.ts';

test('Rust MCP switch and packaged/source binary paths are isolated and fall back to TS', () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-bin-'));const home=fs.mkdtempSync(path.join(os.tmpdir(),'mcp-home-'));
  const data=path.join(home,'.podcode');fs.mkdirSync(data);const previous=process.env.PODCODE_HOME;
  try {
    fs.mkdirSync(path.join(root,'rust','target','release'),{recursive:true});fs.writeFileSync(path.join(root,'rust','target','release','podcode-mcp'),'');
    fs.writeFileSync(path.join(data,'rust.json'),JSON.stringify({families:{mcp:'rust'}}));process.env.PODCODE_HOME=data;
    assert.equal(podcodeMcpBinaryPath({rootDir:root}),path.join(root,'rust','target','release','podcode-mcp'));
    assert.equal(podcodeMcpBinaryPath({packaged:true,resourcesPath:root}),null);
    fs.writeFileSync(path.join(root,'podcode-mcp'),'');assert.equal(podcodeMcpBinaryPath({packaged:true,resourcesPath:root}),path.join(root,'podcode-mcp'));
    assert.equal(rustMcpEnabled(data),true);
    const rust=commsMcpConfig('scratch-token',true,true,{rootDir:root,dataDir:data});assert.equal(rust.command,path.join(root,'rust','target','release','podcode-mcp'));assert.deepEqual(rust.args,[]);assert.equal(rust.env.PODCODE_EXECUTIVE,'1');assert.equal(rust.env.PODCODE_EYES,'1');
    fs.writeFileSync(path.join(data,'rust.json'),JSON.stringify({families:{mcp:'ts'}}));assert.equal(rustMcpEnabled(data),false);const ts=commsMcpConfig('scratch-token',false,false,{rootDir:root,dataDir:data});assert.ok(ts.args[0].endsWith('server/comms/mcp.ts'));
  } finally {if(previous===undefined)delete process.env.PODCODE_HOME;else process.env.PODCODE_HOME=previous;fs.rmSync(root,{recursive:true,force:true});fs.rmSync(home,{recursive:true,force:true});}
});
