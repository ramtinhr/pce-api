import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('nginx refuses URL paths and invalid domain labels before rendering or opening listeners',()=>{
  for(const [key,value] of [
    ['API_DOMAIN','api.parscryptoexchange.com/backoffice'],
    ['API_DOMAIN','https://api.example.com'],
    ['WEB_DOMAIN','web.example.com:443'],
    ['LANDING_DOMAIN','bad..example.com'],
    ['PORTAL_DOMAIN','-portal.example.com'],
    ['BACKOFFICE_DOMAIN','bad;server.example.com'],
  ]){
    const result=spawnSync('sh',[fileURLToPath(new URL('../deploy/nginx/start.sh',import.meta.url))],{
      env:{PATH:process.env.PATH,API_DOMAIN:'api.example.com',[key]:value},encoding:'utf8',timeout:5000,
    });
    assert.equal(result.status,1);
    assert.ok(result.stderr.includes(key),result.stderr);
    assert.match(result.stderr,/hostname/);
    assert.doesNotMatch(result.stderr,/cannot create|No such file|address already in use/);
  }
});
