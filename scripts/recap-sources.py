"""Add to each fact of a recap dataset the text of the user's messages it cites, so an evaluation needs no database.

It reads the profile's databases, so it runs on the server, in the profile folder:
  ssh <server> 'cd ~/.local/share/finrod/data/profiles/default && python3 - evals/recaps/<recap>.json' < scripts/recap-sources.py
Rerunning it rewrites the same texts; labels are never changed.
"""
import json, os, re, sqlite3, sys

MAX_CHARS = 1500
path = sys.argv[1]
data = json.load(open(path))
stream = sqlite3.connect("file:finrod.sqlite?mode=ro", uri=True)
chatgpt = sqlite3.connect("file:chatgpt/chatgpt.sqlite?mode=ro", uri=True) if os.path.exists("chatgpt/chatgpt.sqlite") else None

def own(n):
    row = stream.execute("select record from entries where id = ?", (n,)).fetchone()
    if not row: return None
    record = json.loads(row[0])
    if record.get("kind") == "finrod.message": return record["data"]["text"]
    if record.get("kind") != "pi.user": return None
    content = record["model"][0]["content"]
    return content if isinstance(content, str) else "\n".join(p.get("text", "") for p in content if p.get("type") == "text")

def imported(n):
    row = chatgpt and chatgpt.execute("select role, text from messages where id = ?", (n,)).fetchone()
    return row[1] if row and row[0] == "user" else None

before = [(f["id"], f["label"]) for f in data["facts"]]
for fact in data["facts"]:
    cited = []
    for source in (s.strip() for s in fact["source"].split(",")):
        m, c = re.fullmatch(r"#(\d+)", source), re.fullmatch(r"chatgpt #c(\d+)", source)
        text = own(int(m[1])) if m else imported(int(c[1])) if c else None
        cited.append({"source": source, "text": text[:MAX_CHARS] if text else None})
    fact["cited"] = cited
assert [(f["id"], f["label"]) for f in data["facts"]] == before
with open(path + ".tmp", "w") as out: json.dump(data, out, ensure_ascii=False, indent=1)
os.chmod(path + ".tmp", 0o600)
os.replace(path + ".tmp", path)
missing = sum(c["text"] is None for f in data["facts"] for c in f["cited"])
print(f"{len(data['facts'])} facts, {sum(len(f['cited']) for f in data['facts'])} cited messages, {missing} without text")
