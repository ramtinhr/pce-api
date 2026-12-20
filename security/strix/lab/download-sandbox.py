"""Resumable, verified public Strix sandbox pull using curl IPv4 and Docker load.

Only the pinned public image is supported. No Docker daemon/DNS configuration
or TLS verification is changed. Partial chunks remain in ignored local state.
"""
import concurrent.futures as futures
import gzip
import hashlib
import json
from pathlib import Path
import shutil
import socket
import re
import subprocess
import sys
import tarfile
import time

ROOT=Path(__file__).resolve().parents[3]
STATE=ROOT/'.strix/sandbox-image'
STATE.mkdir(parents=True,exist_ok=True,mode=0o700)
IMAGE='ghcr.io/usestrix/strix-sandbox:1.3.0'
REPOSITORY='https://ghcr.io/v2/usestrix/strix-sandbox/'
CHUNK=4*1024*1024
BASE=['curl','-4','-fsSL','--proto','=https','--proto-redir','=https','--connect-timeout','8','--max-time','300','--speed-limit','1024','--speed-time','20']
cdn=['185.199.108.154','185.199.109.154','185.199.110.154','185.199.111.154']

def registry_addresses():
    addresses=[]
    try: addresses=sorted({a[4][0] for a in socket.getaddrinfo('ghcr.io',443,socket.AF_INET)})
    except OSError: pass
    # GitHub's currently reachable registry endpoints, retaining HTTPS hostname
    # validation. They are fallbacks only; the system resolver is not modified.
    return list(dict.fromkeys(addresses+['140.82.121.34','140.82.121.33']))

addresses=registry_addresses()

def metadata(url,headers=()):
    for attempt in range(8):
        result=subprocess.run(BASE+['--max-time','20','--resolve',f'ghcr.io:443:{addresses[attempt%len(addresses)]}',*headers,url],capture_output=True)
        if result.returncode==0: return result.stdout
    raise RuntimeError('Registry metadata unavailable over IPv4 after bounded retries')

token=json.loads(metadata('https://ghcr.io/token?service=ghcr.io&scope=repository:usestrix/strix-sandbox:pull'))['token']
headers=['-H','Authorization: Bearer '+token,'-H','Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json']
raw=metadata(REPOSITORY+'manifests/1.3.0',headers)
manifest=json.loads(raw)
if 'manifests' in manifest:
    reference=next(x['digest'] for x in manifest['manifests'] if x.get('platform',{}).get('architecture')=='amd64' and x.get('platform',{}).get('os')=='linux')
    raw=metadata(REPOSITORY+'manifests/'+reference,headers)
    if 'sha256:'+hashlib.sha256(raw).hexdigest()!=reference: raise RuntimeError('Manifest digest mismatch')
    manifest=json.loads(raw)
private=STATE/'verified-manifest.json'
private.write_bytes(raw)

def sha(path):
    result=hashlib.sha256()
    with path.open('rb') as file:
        for data in iter(lambda:file.read(1024*1024),b''): result.update(data)
    return 'sha256:'+result.hexdigest()

blobs={item['digest']:item for item in [manifest['config']]+manifest['layers']}
if any(not re.fullmatch(r'sha256:[a-f0-9]{64}',digest) or not isinstance(item['size'],int) or item['size']<1 for digest,item in blobs.items()):
    raise RuntimeError('Invalid image blob descriptor')
jobs=[]
total=sum(item['size'] for item in blobs.values())
complete=0
for digest,item in blobs.items():
    destination=STATE/digest.split(':')[1]
    if destination.exists() and destination.stat().st_size==item['size'] and sha(destination)==digest:
        complete+=item['size'];continue
    for start in range(0,item['size'],CHUNK):
        end=min(start+CHUNK,item['size'])-1
        part=STATE/f'{digest.split(":")[1]}.{start}.part'
        if part.exists() and part.stat().st_size==end-start+1: complete+=end-start+1
        else: jobs.append((digest,start,end,part))

def download(job):
    digest,start,end,part=job
    temporary=part.with_suffix('.partial')
    for attempt in range(8):
        command=BASE+['--resolve',f'ghcr.io:443:{addresses[attempt%len(addresses)]}','--resolve',f'pkg-containers.githubusercontent.com:443:{cdn[attempt%len(cdn)]}',*headers,'--range',f'{start}-{end}','--max-filesize',str(end-start+1),'-o',str(temporary),REPOSITORY+'blobs/'+digest]
        result=subprocess.run(command,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE)
        if result.returncode==0 and temporary.exists() and temporary.stat().st_size==end-start+1:
            temporary.replace(part)
            return end-start+1
        time.sleep(min(attempt+1,5))
    raise RuntimeError(f'Chunk unavailable: {digest[:19]}, offset {start}. Rerun to resume completed chunks.')

print(f'Fetching {IMAGE}: {total/1024**3:.2f} GiB; {len(jobs)} chunks remaining',flush=True)
with futures.ThreadPoolExecutor(max_workers=4) as pool:
    pending={pool.submit(download,job) for job in jobs}
    while pending:
        done,pending=futures.wait(pending,timeout=10,return_when=futures.FIRST_COMPLETED)
        for result in done: complete+=result.result()
        inflight=0
        for path in STATE.glob('*.partial'):
            try: inflight+=path.stat().st_size
            except FileNotFoundError: pass
        print(f'Download: {complete/total:.1%} ({complete/1024**2:.0f}/{total/1024**2:.0f} MiB verified-size chunks); {inflight/1024**2:.1f} MiB in flight; {len(pending)} chunks remaining',flush=True)

for digest,item in blobs.items():
    destination=STATE/digest.split(':')[1]
    if not destination.exists() or destination.stat().st_size!=item['size'] or sha(destination)!=digest:
        with destination.open('wb') as output:
            for start in range(0,item['size'],CHUNK):
                with (STATE/f'{digest.split(":")[1]}.{start}.part').open('rb') as source: shutil.copyfileobj(source,output)
    if sha(destination)!=digest: raise RuntimeError('Layer checksum mismatch: '+digest)
print('All compressed layer/config SHA-256 digests verified.',flush=True)
config=json.loads((STATE/manifest['config']['digest'].split(':')[1]).read_bytes())
layers=[]
for number,item in enumerate(manifest['layers']):
    if item['mediaType'] not in ['application/vnd.oci.image.layer.v1.tar+gzip','application/vnd.docker.image.rootfs.diff.tar.gzip']:
        raise RuntimeError('Unsupported layer encoding')
    path=STATE/(item['digest'].split(':')[1]+'.tar')
    if not path.exists() or sha(path)!=config['rootfs']['diff_ids'][number]:
        with gzip.open(STATE/item['digest'].split(':')[1],'rb') as source,path.open('wb') as target: shutil.copyfileobj(source,target)
    if sha(path)!=config['rootfs']['diff_ids'][number]: raise RuntimeError('Uncompressed layer digest mismatch')
    layers.append(path.name)
load_manifest=STATE/'manifest.json'
load_manifest.write_text(json.dumps([{'Config':manifest['config']['digest'].split(':')[1],'RepoTags':[IMAGE],'Layers':layers}]))
archive=STATE/'image.tar'
with tarfile.open(archive,'w') as output:
    for name in dict.fromkeys([manifest['config']['digest'].split(':')[1],'manifest.json']+layers): output.add(STATE/name,arcname=name)
print('Importing verified image into Docker...',flush=True)
subprocess.run(['docker','load','-i',str(archive)],check=True)
subprocess.run(['docker','image','inspect',IMAGE,'--format','{{.Id}}'],check=True)
print('Sandbox image ready.',flush=True)
if '--scan' in sys.argv:
    print('Starting isolated lab assessment; live log is .strix/lab/assessment/scan.log',flush=True)
    sys.exit(subprocess.call([sys.executable,str(ROOT/'security/strix/lab/manage.py'),'scan']))
