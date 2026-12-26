# mongo-doctor

A MongoDB performance assistant for Claude Code. When your database is slow, ask it in plain language. It finds the slow and running queries, explains why they are slow, and suggests the fewest indexes or query changes that fix them.

**It only reads your database. It never changes data, indexes or settings.**

```text
You:    Why is my database slow?
Doctor: All 8 read slots are busy. Three query patterns read the whole orders
        collection (1.2M documents) because no index fits them...
        I1  db.orders.createIndex({ email: 1 })   serves Q1, Q6
        Q4  uses skip: change the query, an index cannot fix it
        Q5  report reads 100% of orders by design: expected cost, no index helps
```

## Connect it to Claude Code (MCP)

Node Version : v24
Connect it after the setup below: the two database users, `npm install` and `.env` ([Start here](#start-here) and [Setup](#setup)).

mongo-doctor is an MCP server: Claude Code starts it in the background and talks to it directly on your machine. You do not run it yourself, and it opens no network port.

### Option A: open the project folder (recommended)

The repository already includes the MCP configuration in [.mcp.json](.mcp.json):

```json
{
  "mcpServers": {
    "mongo-doctor": { "command": "node", "args": ["src/server.ts"] }
  }
}
```

1. Open the `mongo-doctor` folder in Claude Code, in the terminal (`cd mongo-doctor` then `claude`) or in VS Code.
2. Claude Code asks whether to use the `mongo-doctor` server from this project. Allow it.
3. Type `/mcp`. `mongo-doctor` should show as **connected**, with its tools.

This option also loads [CLAUDE.md](CLAUDE.md), which holds the rules the agent follows (read-only, ESR, short reports), and the `/project` command. Use it whenever you can.

### Option B: use it from any folder

To use mongo-doctor while working in another project, add it once for your user, with the full path to `src/server.ts`:

```sh
# macOS / Linux
claude mcp add mongo-doctor --scope user -- node /full/path/to/mongo-doctor/src/server.ts

# Windows
claude mcp add mongo-doctor --scope user -- node "C:\full\path\to\mongo-doctor\src\server.ts"
```

It still reads `.env` from the mongo-doctor folder, and saves reports there. In other folders, `CLAUDE.md` and `/project` are not loaded. The read-only guard still applies, but the agent does not get its working rules, so prefer option A for investigations.

To remove it: `claude mcp remove mongo-doctor --scope user`.

### Check and reconnect

- `/mcp` inside Claude Code shows whether `mongo-doctor` is connected, and reconnects it.
- `claude mcp list` in a terminal lists the configured servers.
- **After changing `.env` or updating mongo-doctor, reconnect it** with `/mcp`, so it restarts with the new settings.
- If it shows as failed, run `node src/server.ts` in the mongo-doctor folder to see the error. See [Troubleshooting](#troubleshooting).

## Start here

### Step 1: Understand the two connection strings

mongo-doctor connects to two databases, and never mixes them:

| Setting | What it is | Permission it needs |
|---|---|---|
| `TARGET_MONGO_URI` | **The database you want to analyze**: your staging or live database | Read-only, plus performance monitoring |
| `AGENT_MONGO_URI` | **mongo-doctor's own storage**: where it keeps what it needs between sessions (your project details, query history, measured cardinality) | Read and write, on the `mongo_agent` database only |

The target is only ever read. The agent store is the only place mongo-doctor writes, and it must be on a **different server** from the target (step 3).

### Step 2: Create a read-only user on the target database

> **The golden rule: always give mongo-doctor read-only permission on the database, plus the performance monitoring role. Never give it a user that can write.**

Connect to the target server as an administrator and run, replacing `<your database>` with the database to analyze:

```js
use admin
db.createUser({
  user: "doctor",
  pwd: passwordPrompt(),   // asks for the password, so it is not saved in your shell history
  roles: [
    { role: "read", db: "<your database>" },   // read the data of this one database
    { role: "clusterMonitor", db: "admin" }    // performance monitoring: server status, running operations, profiler data
  ]
})
```

What these roles allow:

- **`read`** lets it read documents, indexes and query plans in that one database. It cannot insert, update, delete or create indexes.
- **`clusterMonitor`** is MongoDB's built-in monitoring role. It lets it read server status, running operations and the profiler, without changing anything.

Do not give it `readWrite`, `dbAdmin`, `root` or any other role. If the user can write, mongo-doctor refuses to start and names the extra role.

Check the user's roles:

```js
use admin
db.getUser("doctor").roles
```

Then this is the user in `TARGET_MONGO_URI`:

```ini
TARGET_MONGO_URI=mongodb://doctor:<password>@<host>:<port>/<your database>?authSource=admin
```

## How it helps you

- **"The database is slow right now."** It shows what is running, what is waiting, and whether the read and write slots are full.
- **"Which queries are slow?"** It reads MongoDB's profiler and groups slow queries by pattern, with how often each ran and how long it took.
- **"Why is this query slow?"** It explains the query plan without running the query.
- **"What index should I add?"** It suggests indexes by the ESR rule, shares one index across query patterns, and does not suggest an index you already have.
- **"Why does this report take so long?"** It says when the time is the real size of the work and no index will help.
- **"Have we seen this before?"** It remembers query patterns and when they were slow.
- **A short report** of every investigation, saved as a Markdown file.

## Safety

### It never writes to the database you analyze

mongo-doctor never inserts, updates or deletes data. It never creates or drops indexes, and never changes the profiler, users or settings. The index commands in its answers are suggestions for you to review and run yourself.

This is enforced in three places:

1. **Your database user.** You give it a read-only user. At startup it checks the user's roles and refuses to work if the user can write.
2. **The code.** Every command to the database goes through one guard, [src/safety/readOnlyTarget.ts](src/safety/readOnlyTarget.ts). It allows only read commands and refuses everything else before it is sent.
3. **The tests.** `npm test` checks that writes, index changes and profiler changes are refused and never reach the server, and that no tool can reach the database driver directly.

### It keeps the load low

- It explains queries in planner mode, which does not run them.
- It reuses statistics the profiler already recorded, and says how old they are.
- It runs one query at a time, each with a time limit (5 seconds by default).
- Before running a query on a large collection, it asks you. If your client cannot ask, the query is not run.
- It measures field cardinality only when nothing else can show it. It reads a random sample of 1,000 documents and reuses the result for 7 days.

### Keep its own data on a different database server

mongo-doctor keeps its notes (project details, query history, cardinality) in a database called `mongo_agent`. **Put that on a different MongoDB server from the one you analyze,** for example a small local Docker container. Never use an admin login of the analyzed server for it. Then the only login mongo-doctor has for your real server is the read-only one.

### What it sends to the AI

- Query **patterns** with values replaced by placeholders, for example `find({ email: ?string })`.
- Collection, field, index and application names, counts and timings.
- No document contents. The documents it samples for cardinality stay in the process; only counts leave it.

Collection, field and application names come from your database and reach the AI. Keep Claude Code's permission prompts on for shell commands, so a crafted name cannot make it run something without you seeing it.

## How it decides on an index

1. **Use what exists.** If an existing index fits the query, nothing new is suggested. With `user_1` present, a query on `{ user, age }` uses it: `user` narrows the search and `age` is checked on what it finds. Replacing `user_1` with `{ user: 1, age: 1 }` is suggested only if that query is frequent and still reads far too much.
2. **ESR order.** Equality fields first, then sort fields, then range fields. For `find({ status, createdAt >= ? }).sort({ amount: -1 })` that is `{ status: 1, amount: -1, createdAt: 1 }`.
3. **One index for many queries.** A query can use an index when its fields match the start of the index, so queries on `{ user }` and `{ user, age }` share one index.
4. **Regex.** Other filters narrow the search first; the pattern is then checked on every entry they leave. Only a case-sensitive prefix such as `/^abc/` can use the index directly.
5. **Cardinality.** A field with few distinct values (such as a status with 3 values) narrows little, so it gets no index of its own, unless the index also gives a sort order.
6. **When an index is not the answer.** `skip` paging needs a query change. A report that reads most of the collection is the size of the work.

## Requirements

- Node.js 24 or newer
- MongoDB 4.4 or newer for the database you analyze (the minimum for the MongoDB 8.0 driver)
- A second MongoDB server for mongo-doctor's own data
- [Claude Code](https://claude.com/claude-code)

## Setup

Do steps 1 and 2 under [Start here](#start-here) first.

### Step 3: Create the agent store, on another server

Any MongoDB server works. A local one in Docker:

```sh
docker run -d --name mongo-doctor-store -p 127.0.0.1:27020:27017 \
  -e MONGO_INITDB_ROOT_USERNAME=admin -e MONGO_INITDB_ROOT_PASSWORD=<choose one> mongo:8
```

Then create a user that can use only `mongo_agent`:

```js
use admin
db.createUser({ user: "doctor_agent", pwd: passwordPrompt(), roles: [{ role: "readWrite", db: "mongo_agent" }] })
```

Do not use an admin login of the target server here. Then the only login mongo-doctor has for your real server is the read-only one from step 2.

### Step 4: Install and configure

```sh
git clone https://github.com/Kal-EL517/mongo-doctor.git
cd mongo-doctor
npm install
cp .env.example .env
```

Fill in `.env`:

```ini
# The database you analyze (read-only user). Include the database name.
TARGET_MONGO_URI=mongodb://doctor:<password>@db.example.com:27017/shop?authSource=admin
# mongo-doctor's own data, on a different server.
AGENT_MONGO_URI=mongodb://doctor_agent:<password>@127.0.0.1:27020/mongo_agent?authSource=admin
```

Check that everything works:

```sh
npm test
```

### Step 5: Connect it to Claude Code

Connect it as described in [Connect it to Claude Code (MCP)](#connect-it-to-claude-code-mcp) at the top: open this folder in Claude Code, allow the `mongo-doctor` server, and check it with `/mcp`.

Run `/project` once and answer three questions: what the project does, which collections matter most, and whether it mostly reads or writes. The answers shape later advice; a write-heavy project gets fewer index suggestions.

## Using it

Ask in your own words:

| You ask | It does |
|---|---|
| "My database is slow, what's happening?" | Checks running and waiting operations, slots, locks, connections and memory, then the profiler |
| "Which queries are slow?" | Lists slow query patterns from the profiler, slowest first |
| "Why is this slow: orders with status paid, newest first?" | Explains the plan and suggests an index or a query change |
| "What indexes does orders have?" | Lists indexes and the document count |
| "Run it and show the real numbers" | Runs the query with a time limit; asks you first on a large collection |
| "Have we seen this query before?" | Compares with the saved history |

At the end of each investigation it saves a short report in `report/`, for example:

```md
### 1. `find({ email })` (app_mobile)
104 times, avg 3.7 s, reads up to 695k docs, returns 139

**Answer:** No index on email, so every search reads the collection.

**Fix:** `db.orders.createIndex({ email: 1 })`
```

## The profiler

The list of slow queries comes from MongoDB's profiler. If it is off, mongo-doctor tells you and suggests this, to start with operations slower than 2 seconds:

```js
use <your database>
db.setProfilingLevel(1, { slowms: 2000 })
db.getProfilingStatus()
// To turn it off later:
db.setProfilingLevel(0)
```

Level 1 writes one small record for each slow operation, so the extra load is small. `slowms` also sets which operations the server log reports as slow. Do not use level 2 on a busy server: it records every operation. mongo-doctor never changes the profiler itself.

The profiler keeps only recent entries (a small capped collection), so mongo-doctor says how far back its data goes.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `TARGET_MONGO_URI` | required | The database you analyze, with a read-only user and the database name |
| `AGENT_MONGO_URI` | required | Server for mongo-doctor's own data; it always uses the `mongo_agent` database |
| `LARGE_COLLECTION_DOCS` | `10000` | Above this, running a query needs your approval |
| `QUERY_MAX_TIME_MS` | `5000` | Time limit for each read, at most 60000 |
| `REPORTS_DIR` | `report` | Folder for reports, relative to the project |

## What it stores

In the `mongo_agent` database:

| Collection | Contents |
|---|---|
| `projects` | Your `/project` answers, one per analyzed database (identified by host and database, never by login) |
| `query_history` | Query patterns (no values) and what was seen each time |
| `field_stats` | Measured cardinality: counts only, reused for 7 days |

Reports in `report/` describe your database, so that folder is not committed (see `.gitignore`).

## Tools

| Tool | What it does |
|---|---|
| `check_health` | Running, long-running and waiting operations, read and write slots, locks, connections, memory |
| `check_profiler` | Profiler status, and slow queries grouped by pattern with reasons and an index plan |
| `explain_query` | Plan for a `find` query without running it; runs it only on request |
| `get_indexes` | Indexes and document count of a collection |
| `save_project`, `get_project` | Your project description |
| `save_report` | A short report in the `report/` folder |

## Project structure

```text
src/
  server.ts       MCP server and tools
  config/         .env validation
  safety/         read-only guard, permission check, value placeholders, one-query-at-a-time queue
  analysis/       ESR index rules, index plan, aggregation analysis, cardinality
  tools/          health, profiler, explain, indexes, reports
  db/             connections and the agent store (project, history, cardinality)
test/             unit tests, read-only guard tests, live tests against your .env
CLAUDE.md         rules the agent follows while it works
```

## Limits

- It cannot query a server that is down. It says so and suggests what to check on the host.
- MongoDB does not report CPU percentage; check it on the host.
- It analyzes `find` queries and aggregations; updates and deletes are listed but not analyzed in depth.
- A health check is a snapshot. Slow queries that finished before the profiler's oldest entry are not seen.
- Index suggestions are based on query patterns and samples. Check them on a copy or at a quiet time before relying on them.

## Troubleshooting

- **`/mcp` shows mongo-doctor as failed.** Run `node src/server.ts` in the project folder to see the error.
- **"Invalid environment variables".** A URI in `.env` is missing or has no database name.
- **"TARGET user is not read-only".** The target login can write. Use a read-only user, as in setup step 2.
- **"Cannot reach the target database".** The server is down, or the host, port or network is wrong.
- **No slow queries listed.** The profiler is off, or nothing was slower than 2 seconds. Ask for a lower limit, for example "show queries slower than 500 ms".
