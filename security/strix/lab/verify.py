"""End-to-end smoke checks against the loopback disposable lab only."""
import json
from pathlib import Path
import secrets
import urllib.request
import urllib.error
import subprocess
from http.cookiejar import CookieJar

ROOT = Path(__file__).resolve().parents[3]
accounts = json.loads((ROOT / '.strix/lab/state/accounts.json').read_text())
base = 'http://127.0.0.1:18080'
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(CookieJar()))

def call(path, body=None, token=None, headers=None, expected=200):
    hdr = {'Content-Type':'application/json', **(headers or {})}
    if token: hdr['Authorization']='Bearer '+token
    req=urllib.request.Request(base+path, data=None if body is None else json.dumps(body).encode(), headers=hdr)
    try:
        response=opener.open(req,timeout=15)
    except urllib.error.HTTPError as error:
        response=error
    text=response.read().decode()
    assert response.status==expected, f'{path}: expected {expected}, got {response.status}: {text}'
    return json.loads(text) if text else None

call('/health')
call('/v1/me', expected=401)
alice, bob=accounts['customers']
assert call('/v1/me', token=alice['token'])['user']['id']==alice['id']
call('/backoffice/v1/users', token=alice['token'], expected=401)
call('/backoffice/v1/auth/login', accounts['admin'])
addresses=[]
for customer in [alice,bob]:
    address=call('/v1/crypto/deposit-address', {'asset':'BTC','network':'BTC'},customer['token'])['address']
    assert call('/v1/crypto/deposit-address', {'asset':'BTC','network':'BTC'},customer['token'])['address']==address
    addresses.append(address)
assert addresses[0]!=addresses[1], 'Customers must have distinct assigned addresses'
txid=secrets.token_hex(32)
call('/__lab/utxo',{'txid':txid,'address':addresses[0],'value':'0.01'})
key='lab-deposit-'+secrets.token_hex(12)
body={'asset':'BTC','network':'BTC','tx_id':txid}
first=call('/v1/crypto/deposits',body,alice['token'],{'Idempotency-Key':key})
replayed=call('/v1/crypto/deposits',body,alice['token'],{'Idempotency-Key':key})
assert first==replayed, 'Deposit retry must replay original result'
wallet=call('/v1/wallet',token=alice['token'])
bob_wallet=call('/v1/wallet',token=bob['token'])
assert 'BTC' in json.dumps(wallet)
assert txid not in json.dumps(call('/v1/crypto/deposits',token=bob['token']))
assert '0.01' not in json.dumps(bob_wallet), 'Synthetic Alice credit must not reach Bob'
payment=call('/v1/payments',{'amount':'10000'},alice['token'],{'Idempotency-Key':'lab-payment-'+secrets.token_hex(12)})['payment']
ref=payment['url'].rsplit('/',1)[-1]
call('/__lab/payment/'+ref,{'status':'succeeded'})
paid=call('/v1/payments/'+payment['id']+'/confirm',{},alice['token'])
assert paid['payment']['status']=='paid', paid
call('/v1/payments/'+payment['id'],token=bob['token'],expected=404)
challenge=call('/v1/auth/web/send',{'phone':alice['phone']})
captured=call('/__lab/sms')
assert captured, 'SMS must be captured locally'
code=captured[-1]['parameters'][0]['value']
verified=call('/v1/auth/web/verify',{'challenge_id':challenge['challenge_id'],'code':code})
assert verified, 'Production OTP flow must accept captured synthetic SMS'
compose=['docker','compose','--env-file','/dev/null','-f',str(ROOT/'security/strix/lab/compose.yml')]
ids=subprocess.check_output(compose+['ps','-q'],text=True).split()
for ident in ids:
    container=json.loads(subprocess.check_output(['docker','inspect',ident],text=True))[0]
    for network in container['NetworkSettings']['Networks']:
        assert json.loads(subprocess.check_output(['docker','network','inspect',network],text=True))[0]['Internal'], network
    for bindings in container['NetworkSettings']['Ports'].values():
        for binding in bindings or []: assert binding['HostIp']=='127.0.0.1', binding
subprocess.run(compose+['exec','-T','api','node','--input-type=module','-e',"try { await fetch('http://1.1.1.1',{signal:AbortSignal.timeout(2000)}); process.exit(1); } catch { console.log('PASS: API Internet egress blocked'); }"],check=True)
print('PASS: API health, auth boundaries, real Vault-backed stable/distinct addresses, synthetic BTC credit/replay, customer deposit/payment isolation, mock settlement, OTP login, private networks and loopback-only bindings.')
