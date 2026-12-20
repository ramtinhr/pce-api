#!/usr/bin/env python3
"""Operate only the fixed, disposable marketbot-strix-lab Compose project."""
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import sys
import signal
import time
import tempfile

ROOT = Path(__file__).resolve().parents[3]
LAB = ROOT / '.strix/lab'
COMPOSE = ['docker', 'compose', '--env-file', '/dev/null', '-f', str(ROOT / 'security/strix/lab/compose.yml')]

def run(args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)

def compose(*args, **kwargs):
    return run(COMPOSE + list(args), **kwargs)

def stop_services(*services):
    result=subprocess.run(COMPOSE+['stop',*services],capture_output=True,text=True)
    if result.returncode == 0: return
    print('Docker could not signal a lab container externally; requesting graceful shutdown inside its namespace.',flush=True)
    # Some host AppArmor/runc combinations deny daemon-originated signals.
    # Signal only PID 1 of this fixed project's explicitly named services.
    for service in services:
        subprocess.run(COMPOSE+['exec','-T',service,'sh','-c','kill -TERM 1'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    for _ in range(50):
        running=subprocess.check_output(COMPOSE+['ps','--status','running','--services'],text=True).split()
        if not set(services).intersection(running): return
        time.sleep(0.2)
    raise RuntimeError('Lab services could not stop; original Docker error: '+result.stderr)

def private(path, text):
    path.write_text(text)
    path.chmod(0o600)

def stop_relay():
    pidfile = LAB / 'relay.pid'
    if pidfile.exists():
        pid=int(pidfile.read_text())
        try:
            command=Path(f'/proc/{pid}/cmdline').read_bytes()
            if str(ROOT / 'security/strix/lab/relay.py').encode() in command:
                os.kill(pid,signal.SIGTERM)
        except (FileNotFoundError,ProcessLookupError): pass
        pidfile.unlink(missing_ok=True)

def start_relay():
    stop_relay()
    gateway=subprocess.check_output(COMPOSE+['ps','-q','gateway'],text=True).strip()
    with (LAB/'relay.log').open('ab') as log:
        relay=subprocess.Popen([sys.executable,str(ROOT/'security/strix/lab/relay.py'),gateway],stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
    private(LAB/'relay.pid',str(relay.pid))
    time.sleep(0.3)
    if relay.poll() is not None: raise RuntimeError('Loopback relay failed; see .strix/lab/relay.log')

def prepare():
    LAB.mkdir(parents=True, exist_ok=True, mode=0o700)
    if (LAB / 'api.env').exists():
        operator_path = LAB / 'operator.env'
        if 'LAB_UID=' not in operator_path.read_text():
            with operator_path.open('a') as file:
                file.write(f'LAB_UID={os.getuid()}\nLAB_GID={os.getgid()}\n')
        if not (LAB / 'redis.env').exists():
            redis = secrets.token_hex(32)
            private(LAB / 'redis.env', f'REDIS_PASSWORD={redis}\n')
            with (LAB / 'api.env').open('a') as file:
                file.write(f'REDIS_PASSWORD={redis}\n')
        return
    # Build from filtered current source, never from .env, wallet recovery or
    # an operator's runtime config directory.
    output = subprocess.check_output(['node', 'scripts/strix-scan.mjs', '--prepare'], cwd=ROOT, text=True)
    print(output, flush=True)
    source = Path(next(line.split(' files in ', 1)[1] for line in output.splitlines() if line.startswith('Prepared ')))
    shutil.copytree(source, LAB / 'build/api')
    wallet = ROOT.parent / 'marketbot-wallet'
    for name in ['package.json', 'package-lock.json', 'Dockerfile.vault', 'src']:
        src, dst = wallet / name, LAB / 'build/wallet' / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_symlink():
            raise RuntimeError('Wallet source symlinks are not accepted')
        if src.is_dir():
            shutil.copytree(src, dst, symlinks=True)
            if any(p.is_symlink() for p in dst.rglob('*')):
                raise RuntimeError('Wallet source symlinks are not accepted')
        else:
            shutil.copyfile(src, dst)
    runtime, operator, root_token = (secrets.token_hex(32) for _ in range(3))
    private(LAB / 'operator.env', f'POSTGRES_USER=lab_operator\nPOSTGRES_DB=strix_lab\nPOSTGRES_PASSWORD={operator}\nDB_PASSWORD={runtime}\nLAB_UID={os.getuid()}\nLAB_GID={os.getgid()}\n')
    private(LAB / 'vault.env', f'VAULT_DEV_ROOT_TOKEN_ID={root_token}\n')
    redis = secrets.token_hex(32)
    private(LAB / 'redis.env', f'REDIS_PASSWORD={redis}\n')
    private(LAB / 'api.env', f'DB_PASSWORD={runtime}\nCUSTOMER_AUTH_SECRET={secrets.token_hex(32)}\nREDIS_PASSWORD={redis}\n')
    private(LAB / 'wallet.env', 'HD_WALLET_ID=strix-public-test\nHD_IDENTITY_ADDRESS=bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu\nHD_SOCKET_PATH=/wallet-socket/wallet.sock\nVAULT_ADDR=https://vault:8200\nVAULT_CACERT=/vault-ca.pem\nVAULT_TOKEN_FILE=/wallet-auth/token\nHD_VAULT_MOUNT=secret\nHD_VAULT_SECRET_PATH=strix-public-test\nHD_VAULT_SECRET_VERSION=1\n')
    (LAB / 'state').mkdir(mode=0o700)
    tls = LAB / 'mock-tls'
    tls.mkdir(mode=0o755)
    run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '7', '-subj', '/CN=mocks', '-addext', 'subjectAltName=DNS:mocks,DNS:rpc-a,DNS:rpc-b', '-keyout', str(tls / 'key.pem'), '-out', str(tls / 'cert.pem')], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    # These are disposable simulator TLS keys, never real custody credentials.
    (tls / 'key.pem').chmod(0o644)
    (LAB / 'vault-ca.pem').touch()

def up():
    prepare()
    shutil.copytree(ROOT / 'security/strix/lab', LAB / 'build/api/security/strix/lab', dirs_exist_ok=True, ignore=shutil.ignore_patterns('__pycache__'))
    compose('config', '--quiet')
    for target, dockerfile in [('api','security/strix/lab/Dockerfile'), ('wallet','Dockerfile.vault')]:
        context = LAB / 'build' / target
        if target == 'wallet':
            path = context / dockerfile
            path.write_text(path.read_text().replace('FROM node:24-alpine\n','FROM node:24-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5\n'))
        if os.environ.get('STRIX_LAB_OFFLINE_DEPS') == '1':
            repository = ROOT if target=='api' else ROOT.parent / 'marketbot-wallet'
            run(['npm','ls','--omit=dev','--all'],cwd=repository,stdout=subprocess.DEVNULL)
            modules = repository / 'node_modules'
            for file in modules.rglob('*'):
                if file.is_symlink() and not file.resolve().is_relative_to(modules.resolve()):
                    raise RuntimeError('Installed dependency symlink escapes node_modules')
            if (context / 'node_modules').exists():
                shutil.rmtree(context / 'node_modules')
            shutil.copytree(modules, context / 'node_modules', symlinks=True)
            contents = (context / dockerfile).read_text()
            contents = '\n'.join('COPY node_modules ./node_modules\nRUN npm prune --offline --omit=dev --ignore-scripts --no-audit --no-fund' if line.startswith('RUN npm ci ') else line for line in contents.splitlines())+'\n'
            dockerfile = '.lab-offline.Dockerfile'
            (context / dockerfile).write_text(contents)
            (context / (dockerfile+'.dockerignore')).write_text('.git\n.env*\n*.log\n__pycache__\n')
        build_args = ['--build-arg','LAB_NODE_IMAGE='+os.environ['STRIX_LAB_NODE_IMAGE']] if target=='api' and os.environ.get('STRIX_LAB_NODE_IMAGE') else []
        run(['docker','buildx','build','--load','--allow','network.host','--network','host',*build_args,'-t',f'marketbot-strix-lab-{target}:local','-f',str(context / dockerfile),str(context)])
    private(LAB / 'build-settings.json', json.dumps({'api_base':os.environ.get('STRIX_LAB_NODE_IMAGE','production-default-node22'), 'offline_dependencies':os.environ.get('STRIX_LAB_OFFLINE_DEPS')=='1'},indent=2))
    start_existing()
    print('Lab endpoint: http://127.0.0.1:18080\nSynthetic credentials: ' + str(LAB / 'state/accounts.json'), flush=True)
    compose('ps')

def start_existing():
    """Restore the existing lab, including ephemeral Vault state, without rebuilding."""
    stop_services('gateway', 'api', 'wallet', 'mocks')
    compose('up', '-d', '--wait', 'postgres', 'redis', 'vault', 'mocks')
    cert = subprocess.check_output(COMPOSE + ['exec', '-T', 'vault', 'cat', '/tmp/vault-tls/vault-ca.pem'])
    (LAB / 'vault-ca.pem').write_bytes(cert)
    compose('run', '--rm', 'initialize')
    compose('up', '-d', '--wait', 'wallet', 'api', 'gateway')
    start_relay()

def scan():
    running = set(subprocess.check_output(COMPOSE + ['ps', '--status', 'running', '--services'], text=True).split())
    required = {'postgres', 'redis', 'vault', 'mocks', 'wallet', 'api', 'gateway'}
    if not required.issubset(running):
        if not (LAB / 'build-settings.json').exists():
            sys.exit('Lab is not prepared. Run npm run security:lab:up first.')
        print('Lab services are stopped; restoring the existing isolated lab before scanning.', flush=True)
        try:
            start_existing()
        except subprocess.CalledProcessError:
            sys.exit('Lab startup failed. Inspect npm run security:lab:logs before retrying.')
    # The scanner sees only the front network. API, DB, custody and mock
    # networks are internal and have no external network attachment.
    try:
        compose('exec', '-T', 'api', 'wget', '-qO-', 'http://127.0.0.1:8080/health')
    except subprocess.CalledProcessError:
        sys.exit('Lab API health check failed. Inspect npm run security:lab:logs before retrying.')
    assessment = LAB / 'assessment'
    assessment.mkdir(exist_ok=True, mode=0o700)
    run_dir = Path(tempfile.mkdtemp(prefix='run-',dir=assessment))
    sources=[]
    for target in ['api','wallet']:
        source=run_dir / ('source-'+target)
        shutil.copytree(LAB/'build'/target,source,symlinks=True,ignore=shutil.ignore_patterns('__pycache__','.lab-offline.Dockerfile*'))
        sources.append(source)
    instructions = (ROOT / 'security/strix/scope.md').read_text()
    instructions += '\nLAB AUTHORIZATION: http://lab-api:8080 is the isolated authorized live API. Test this URL only. The copied API and wallet sources are authorized. Read synthetic credentials below. Do not contact lab.invalid; it is a placeholder. Payment and RPC mocks are limited simulators; document coverage gaps. API runs NODE_ENV=production; SMS fetch is redirected by a lab-only preload. Vault uses disposable TLS dev mode and a public mnemonic; never report the public mnemonic as a leaked production secret. Wallet provides derivation, not signing. Test two-customer isolation, auth, allocation uniqueness, and immutable wallet identity.\n'
    instructions += (LAB / 'state/accounts.json').read_text()
    instructions += '\nPreinstalled node_modules are included for offline tests; focus source analysis on project code, not dependency trees. The copied sources are writable assessment copies, not the live build directories. Read dependency manifests for dependency review. All scanner network activity is restricted to the internal front network.\n'
    instructions += '\nLocal connectivity: the sandbox HTTP proxy can return 500 for private Docker DNS names. Use curl --noproxy "*" http://lab-api:8080/health to confirm direct access. For Python HTTP clients use trust_env=False or set NO_PROXY=lab-api,localhost,127.0.0.1 in tool commands. A proxy failure is a lab tooling issue, not an application vulnerability.\n'
    instructions += '\nBuild settings and known runtime differences: '+(LAB/'build-settings.json').read_text()+'\n'
    instructions += '\nThe /__lab/ gateway prefix exposes intentional test fixture controls, not application endpoints. GET /__lab/sms retrieves captured synthetic OTPs. POST /__lab/payment/<intent-id> with {"status":"succeeded"} simulates settlement. POST /__lab/utxo with {"txid":"<64 lowercase hex>","address":"<assigned address>","value":"0.01"} configures a synthetic confirmed BTC transfer on both simulated nodes. Do not report these lab-only controls as production vulnerabilities. Both RPC nodes share a simulator, so independent-node security is not validated.\n'
    scope = run_dir / 'scope.md'
    private(scope, instructions)
    model = os.environ.get('STRIX_LLM') or 'chatgpt/gpt-6.1-sol'
    env = {**os.environ, 'STRIX_LLM': model, 'STRIX_DOCKER_SANDBOX_NETWORK': 'marketbot-strix-lab-front'}
    with (assessment / 'scan.log').open('ab', buffering=0) as log:
        log.write(f'\n=== Assessment {run_dir.name}; model {model} ===\n'.encode())
        args = ['strix', '-n', '-t', str(sources[0]), '-t', str(sources[1]), '-t', 'http://lab-api:8080', '--instruction-file', str(scope), '--scan-mode', 'deep', '--scope-mode', 'full', '--max-budget', os.environ.get('STRIX_MAX_BUDGET', '10'), '--max-turns', os.environ.get('STRIX_MAX_TURNS', '100')]
        print('Live log: ' + str(assessment / 'scan.log'), flush=True)
        print('Model: ' + model, flush=True)
        process = subprocess.Popen(args, cwd=run_dir, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        for line in iter(process.stdout.readline, b''):
            log.write(line)
            sys.stdout.buffer.write(line)
            sys.stdout.buffer.flush()
        sys.exit(process.wait())

if __name__ == '__main__':
    action = sys.argv[1] if len(sys.argv) == 2 else ''
    if action == 'up': up()
    elif action == 'scan': scan()
    elif action == 'status': compose('ps')
    elif action == 'logs': compose('logs', '--tail', '100', '-f')
    elif action == 'down':
        stop_relay()
        stop_services('gateway','api','wallet','mocks','postgres','redis','vault')
        compose('down')
    else: sys.exit('Usage: manage.py up|scan|status|logs|down (down preserves lab volumes)')
