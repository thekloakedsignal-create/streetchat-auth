"""Load the 478 OC unhoused-services chunks into the local Postgres/pgvector
database, embedding via the Neon AI Gateway (qwen3-embedding-0-6b, 1024-dim).
Reads gateway creds from .env.local; DB is local TCP (postgresql://postgres:rag_local@localhost/rag_oc).
Usage: python3 load_local.py [--check] [--limit N]
"""
import json, os, sys, time, urllib.request

BASE = os.path.join(os.path.dirname(os.path.abspath(__file__)))
ENV = {}
for line in open(os.path.join(BASE, '.env.local')):
    if '=' in line and not line.startswith('#'):
        k, v = line.strip().split('=', 1)
        ENV[k] = v.strip('"')
GATEWAY = ENV['NEON_AI_GATEWAY_BASE_URL']
TOKEN = ENV['NEON_AI_GATEWAY_TOKEN']
MODEL = 'qwen3-embedding-0-6b'
BATCH = 20

def embed_batch(texts):
    req = urllib.request.Request(
        f"{GATEWAY}/v1/embeddings",
        data=json.dumps({'model': MODEL, 'input': texts}).encode(),
        headers={'Authorization': f'Bearer {TOKEN}', 'Content-Type': 'application/json'},
        method='POST')
    with urllib.request.urlopen(req, timeout=120) as r:
        return [d['embedding'] for d in json.load(r)['data']]

import psycopg
chunks = [json.loads(l) for l in open(os.path.join(BASE, 'data/chunks.jsonl')) if l.strip()]
manifest = json.load(open(os.path.join(BASE, 'data/manifest.json')))
docs = {}
for m in manifest:
    if m.get('status') == 'ok' and m.get('text_file'):
        docs[m.get('source_url') or m.get('url')] = {
            'title': m.get('title'), 'category': m.get('category'),
            'fetched_at': m.get('fetched_at'),
            'text': open(m['text_file']).read()}
print(f"{len(chunks)} chunks, {len(docs)} documents")
if '--check' in sys.argv:
    print('Check OK'); sys.exit(0)
limit = int(next((a.split('=')[1] for a in sys.argv if a.startswith('--limit=')), len(chunks)))

conn = psycopg.connect("postgresql://postgres:rag_local@localhost/rag_oc")
embedded, skipped = 0, 0
for start in range(0, min(limit, len(chunks)), BATCH):
    batch = chunks[start:start+BATCH]
    todo = []
    with conn.cursor() as cur:
        for c in batch:
            cur.execute("SELECT 1 FROM chunks c JOIN documents d ON d.id=c.document_id WHERE d.source_url=%s AND c.chunk_index=%s",
                        (c['source_url'], c['chunk_index']))
            if cur.fetchone() is None:
                todo.append(c)
            else:
                skipped += 1
    if not todo:
        continue
    vecs = embed_batch([c['text'] for c in todo])
    assert len(vecs[0]) == 1024, f"dim {len(vecs[0])}"
    with conn.cursor() as cur:
        for c, v in zip(todo, vecs):
            doc = docs.get(c['source_url'], {'title': c.get('title'), 'category': c.get('category'), 'fetched_at': c.get('fetched_at'), 'text': ''})
            cur.execute(
                "INSERT INTO documents (source_url, title, category, fetched_at, text) VALUES (%s,%s,%s,%s,%s) "
                "ON CONFLICT (source_url) DO NOTHING RETURNING id",
                (c['source_url'], doc['title'], doc['category'], doc['fetched_at'], doc['text']))
            row = cur.fetchone()
            doc_id = row[0] if row else cur.execute(
                "SELECT id FROM documents WHERE source_url=%s", (c['source_url'],)).fetchone()[0]
            cur.execute(
                "INSERT INTO chunks (document_id, chunk_index, text, embedding, model, metadata) VALUES (%s,%s,%s,%s::vector,%s,%s) "
                "ON CONFLICT (document_id, chunk_index) DO NOTHING",
                (doc_id, c['chunk_index'], c['text'], '[' + ','.join(map(str, v)) + ']', MODEL,
                 json.dumps({'source_url': c['source_url'], 'category': c['category']})))
            embedded += 1
    conn.commit()
    print(f"embedded {embedded} (skipped {skipped})", flush=True)
    time.sleep(0.5)
print(f"DONE embedded={embedded} skipped={skipped} model={MODEL}")
