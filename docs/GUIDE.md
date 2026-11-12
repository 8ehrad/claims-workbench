# Claims Workbench: interview guide

This guide explains the project as it exists in this repository: its purpose, architecture, security boundaries, workflows, operational behavior, and limitations. It is intended to help you give a clear interview demo and answer follow-up questions about how the system works.

## 1. The short version

Claims Workbench is an independent portfolio demonstration of a travel-claims workflow. A dashboard lets handlers review a synthetic queue, while durable LangGraph agents gather policy evidence and propose decisions. The backend owns authorization, payout arithmetic, decision records, and simulated payments. A handler must approve a held payout. A separate Copilot can answer questions and prepare actions using the signed-in handler's permissions. Isolated evaluations measure changes against synthetic handler decisions.

The main engineering point is the boundary between probabilistic model behavior and deterministic application rules: models can investigate and explain, while code validates decisions, calculates payouts, enforces handler permissions, and records payments.

This is a portfolio demo, not an insurer's system. It uses synthetic claims and illustrative rules, does not make real payments, and has not been assessed for production insurance use. The site uses Hiscox's official logo with a “Prepared for Hiscox” caption; it is not affiliated with Hiscox. The repository credits its source adaptation in [`NOTICE.md`](../NOTICE.md).

## 2. System map

The deployed route uses a React dashboard served by the application Lambda, Supabase Auth and PostgreSQL, two AgentCore runtimes, an AgentCore Gateway, and a separate read-only context service. Model calls go through OpenRouter. AgentCore Memory is optional and is not the system of record.

```mermaid
flowchart TB
    H[Handler in browser]
    UI[React dashboard]
    AUTH[Supabase Auth]
    API[Public Lambda Function URL<br/>FastAPI API and built dashboard]
    DB[(Supabase PostgreSQL<br/>claims_workbench schema)]
    AG[AgentCore claim runtime]
    CO[AgentCore Copilot runtime]
    GW[AgentCore Gateway<br/>SigV4 and policy checks]
    CTX[Context Lambda<br/>read-only MCP tools]
    LLM[OpenRouter model API]
    MEM[(Optional AgentCore Memory)]
    CW[CloudWatch logs]

    H --> UI
    UI <-->|sign-in and session| AUTH
    UI -->|Bearer JWT on API requests| API
    API -->|queries and transactions| DB
    API -->|InvokeAgentRuntime| AG
    API -->|InvokeAgentRuntime| CO
    AG -->|tool calls| GW
    GW -->|application API target<br/>agent API key| API
    GW -->|context target<br/>IAM-authenticated MCP| CTX
    CO -->|app calls with handler JWT| API
    CO -->|context tools through Gateway| GW
    AG -->|model calls| LLM
    CO -->|model calls| LLM
    AG -->|LangGraph checkpoints| DB
    CO -->|LangGraph checkpoints| DB
    AG -.optional.-> MEM
    CO -.optional.-> MEM
    API --> CW
    AG --> CW
    CO --> CW
    CTX --> CW
```

**Reading the diagram:** the browser talks to the application API and Supabase Auth. The application Lambda is the public entry point; its API endpoints enforce identity and authorization. The claim agent reaches backend and context tools through the Gateway in the deployed setup. The Copilot calls backend operations directly with the handler's JWT and uses the Gateway for context tools. Locally, the same agent interfaces can use direct HTTP/MCP routes instead of the Gateway.

### Component responsibilities

| Component                        | Responsibility                                                                                                  | Trust boundary                                                                                                |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| React dashboard                  | Queue, claim detail, decisions, configuration, evaluations, Copilot UI                                          | Holds a Supabase session and the public Supabase URL/publishable key; does not connect to PostgreSQL directly |
| FastAPI backend (`backend/`)     | Auth checks, API, workflow state, payout calculation, simulated payment, evaluation scoring and Copilot records | Authoritative application layer; checks every handler or agent request                                        |
| Claim agent (`agent/harness.py`) | Screens claim text, investigates with tools, proposes a decision, resumes durable work                          | Model output is untrusted input to backend operations                                                         |
| Copilot (`agent/copilot/`)       | Answers handler questions and proposes actions through typed tools                                              | Runs as a handler; backend revalidates the handler JWT and permission on each request                         |
| Context service (`context/`)     | Seven read-only MCP lookups over synthetic policy/manual/reference files                                        | No write tools; deployed Function URL is IAM-authenticated and reached through Gateway                        |
| Supabase Auth                    | Handler sign-in and signed access tokens                                                                        | Identity provider only; handler permissions still come from the application database                          |
| Supabase PostgreSQL              | Application records and LangGraph checkpoint tables in `claims_workbench`                                       | System of record and durable agent state; never seed a shared or business database                            |
| AgentCore Gateway                | MCP facade over the app OpenAPI target and context target; SigV4 and policy enforcement                         | AWS caller identity and Gateway policy add checks around runtime tool calls                                   |
| AgentCore Identity               | Supplies named credentials to deployed runtimes                                                                 | API keys and database credentials stay out of runtime source code                                             |
| OpenRouter                       | Hosts the configured claim, screening, Copilot, improver, and judge model calls                                 | External model provider; the app records usage/cost where the API returns it                                  |
| AgentCore Memory                 | Optional customer and handler memories                                                                          | Best-effort convenience store; PostgreSQL records remain authoritative                                        |
| CloudWatch                       | Lambda and AgentCore runtime logs                                                                               | Operational logs; this is not a complete distributed tracing setup                                            |

## 3. Main workflows

### Claim dispatch and decision

1. A handler starts a dispatch in the dashboard. The backend records a run and its configuration, commits it, then invokes the claim AgentCore runtime. The runtime accepts the request and works in the background.
2. A dispatcher selects eligible queue claims and fans them out up to the configured concurrency. Evaluation runs use evaluation copies instead of live queue claims.
3. Each claim agent gets its own LangGraph thread/checkpoint and starts with a separate security screen of the customer-provided claim text.
4. If screening finds attempted instructions or a false assertion of prior approval, the claim is referred to a handler. Otherwise the claim model investigates using the scoped app tools and the read-only context tools.
5. The agent records an explanation and a decision through the backend. An approval must include a payout calculation made by backend code. The backend checks that the claimed payout exactly matches that calculation for the current attempt.
6. The backend either records a simulated payment, holds the payout for sign-off, or records a decline/referral. A payout above the configured approval limit needs an authorized senior handler.
7. The dashboard polls the durable claim state and displays decision provenance, agent steps, context sources, and payments.

```mermaid
stateDiagram-v2
    [*] --> Waiting
    Waiting --> InProgress: dispatch takes claim
    InProgress --> Decided: decline or refer recorded
    InProgress --> InProgress: investigate and calculate
    InProgress --> Decided: eligible approval paid
    InProgress --> WaitingForSignOff: approval exceeds limit
    InProgress --> WaitingForSignOff: Gateway refuses payment
    WaitingForSignOff --> Decided: senior handler signs off
    WaitingForSignOff --> SentBack: senior handler adds note
    SentBack --> InProgress: resume or next dispatch takes it
    InProgress --> Waiting: failed attempt eligible to retry
    InProgress --> LeftForHandler: exhausted attempts
    Decided --> [*]
    LeftForHandler --> [*]
```

**State notes:** `decided` covers a completed decision; a successful approval also has a simulated payment record. A sent-back decision is retained with its note for audit, removed from the active decision slot, and cannot be paid. The claim agent resumes from its saved interrupt and receives the handler's note. If a resume is missed, a later dispatch can recover eligible work after the heartbeat expires.

### Authentication and authorization

The system uses distinct credentials for handlers, agent-to-backend calls, AWS runtime invocation, and external provider access. None of these credentials substitutes for another.

```mermaid
sequenceDiagram
    autonumber
    participant H as Handler
    participant UI as Dashboard
    participant S as Supabase Auth
    participant API as FastAPI Lambda
    participant DB as PostgreSQL
    participant R as AgentCore runtime
    participant G as Gateway

    H->>UI: Email and password
    UI->>S: Supabase sign-in
    S-->>UI: Short-lived access JWT
    UI->>API: API request with Bearer JWT
    API->>S: Fetch/refresh project's signing keys (JWKS)
    API->>API: Verify signature, expiry and audience
    API->>DB: Resolve token email to configured handler and role
    API-->>UI: Authorized response or 401/403
    API->>R: InvokeAgentRuntime with AWS IAM role
    R->>G: SigV4-signed tool request
    G->>API: Agent operation with agent API key
    API->>DB: Enforce agent-only route rules
    R->>API: Copilot app call with the same handler JWT
    API->>DB: Revalidate handler identity and permissions
```

#### Handler identity

- The dashboard uses Supabase's public URL and publishable key to sign in. `supabase-js` keeps and refreshes the session in the browser.
- The dashboard sends the access token as `Authorization: Bearer …` to protected backend routes. It does not send a service-role key or database password.
- The backend checks the JWT signature with the project's JWKS, checks the `authenticated` audience and expiry, and requires an email claim. It then looks up that email in the seeded `handlers` table. A valid Supabase user who is not mapped to a handler is denied.
- Handler role/capability is stored in the application database. Senior-only operations use a backend dependency that checks `can_approve_over_limit`; hiding a button in the UI is not the security control.
- Handler emails can be mapped to the synthetic handler IDs through `CLAIMS_HANDLER_EMAILS`; this changes identity mapping, not roles or claim data.

#### Agent and Copilot identity

- Agent-only backend routes require the `X-API-Key` value configured as `CLAIMS_API_KEY`. The key is compared in constant time. A request with this key is the agent's request and cannot use the key as a handler identity.
- The application Lambda invokes AgentCore using its AWS execution role. The runtime retrieves named `OPENROUTER_API_KEY`, `CLAIMS_API_KEY`, and `DATABASE_URL` credentials from AgentCore Identity. The Copilot only retrieves the OpenRouter key and database URL.
- The Copilot receives the current handler JWT as invocation context. Before model work, it calls the backend as that handler; every later data/action call also carries that JWT and is checked again. The JWT is not written into LangGraph checkpoint state.
- The Gateway signs runtime calls with SigV4. Its role retrieves the app API key for the app target and has IAM permission to invoke the context Function URL. Gateway policies limit available tools and enforce the configured payment boundary.

## 4. Agent design and guardrails

### Claim agent

The workflow graph is defined in `agent/harness.py`; the dispatcher is in `agent/dispatcher.py`.

- **Security screen:** a separate structured-output call examines the customer story/items/documents before the claim agent sees them. An unreadable result gets a bounded retry; a flagged claim is referred rather than decided by the claim model.
- **Scoped tools:** claim, policy, customer, and previous-claim identifiers are supplied from runtime context. The model cannot choose an arbitrary claim ID for a tool that is scoped to the current claim. Context tools expose only searches and reads.
- **Code-owned arithmetic:** the model may select evidence and propose benefit lines, but `backend/payout.py` applies item limits, plan maximums, deductibles, other-payer amounts, and rounding. `backend/records.py` validates the structured decision and matches the approval to the saved calculation.
- **Backend-owned outcome:** only backend operations record a decision or payment. A payment must match an approved decision and its amount. The threshold and Gateway policy can hold a payment for senior review.
- **Two independent payment limits:** the app's approval threshold is configurable in Settings; the supplied Gateway policy separately forbids a `pay_claim` call above $1,000. Keep these aligned when changing either policy. A Gateway refusal is recorded and becomes a handler hold.
- **Durable progress:** LangGraph checkpoints are synchronously saved in PostgreSQL after graph steps. Transient model timeouts/rate limits retry from saved progress. Dispatches have bounded concurrency; failed claims get one further attempt before being left for a handler.
- **Human answer:** an over-limit approval pauses at a LangGraph interrupt. Sign-off records the handler and simulated payment; send-back records the note and resumes the graph with the note. Conditional database updates prevent two concurrent answers from both winning.
- **Replay safety:** matching repeated decisions/payment operations return the existing record or are rejected based on state; database uniqueness and conditional status transitions protect concurrent/replayed actions.

### Copilot

The Copilot is a distinct graph, not a chat wrapper around privileged backend access. Its tools are typed and divided into claim, customer, context, work, and action tools. It can inspect claims and work, start a dispatch/evaluation, send a held decision back with a note, and ask to sign off a held payout.

A Copilot sign-off tool never pays directly. Code checks that the handler can approve over the limit and that the claim is a live claim currently held for sign-off. The graph interrupts and displays a confirmation card. Only after the handler confirms does the backend recheck the held state and record payment. If the claim changed since the card was shown, the sign-off is canceled. The backend supplies the amount from the saved decision rather than trusting model arguments.

The Copilot can use context tools and existing records to answer questions, but it may explain a decision without independently retrieving every policy section it cites. Treat its answer as assistance; inspect the recorded sources and claim evidence for consequential conclusions.

### Context layer

`context/server.py` exposes seven read-only MCP tools: term lookup, field descriptions, plan lookup, claim rules, reference-data search, document search, and full section reads. Sources are returned with results and stored in claim steps/cards so the UI can show provenance. Policy wording and manual text are synthetic and illustrative.

The context service is stateless and does not own claims or decisions. It has no write tools. The deployed context Lambda Function URL uses IAM authorization; the Gateway invokes it with its role. In local Compose, it is reachable only on the internal service network.

## 5. Data, evaluation, and improvement

### Data model

PostgreSQL uses the isolated `claims_workbench` schema. Important application tables include:

| Area                          | Tables / records                                                                     | Purpose                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| Queue and decisions           | `claims`, `decisions`, `sent_back_decisions`, `calculations`, `payments`             | Current status, active decision, audit of sent-back decisions, deterministic calculations, simulated payments       |
| Evidence and progress         | `steps`, `customers`, `policies`, `documents`, `payout_rules`                        | Synthetic claim/customer/policy data, agent progress, and policy/manual material                                    |
| Agent operations              | `runs`, `run_claims`, `model_calls`, `work_times`, `locks`                           | Dispatch/evaluation status, work assignment, provider usage, elapsed time, and mutual exclusion for agent-wide work |
| Configuration and improvement | `settings`, `versions`, `recipes`, `rounds`, `proposals`, `grades`, `improver_calls` | Versioned agent configuration, review state, scores, and improvement cost                                           |
| Copilot                       | `conversations`, `copilot_turns`, `copilot_steps`                                    | Handler-owned conversations, turn status/confirmation/failure, and tool cards                                       |
| LangGraph persistence         | LangGraph checkpoint tables in the same schema                                       | Durable claim/Copilot graph state used for interrupts and resume                                                    |

The app schema and LangGraph checkpoint state serve different purposes: API tables are the business/audit record; checkpoints hold graph execution state needed to continue work. AgentCore Memory is separate, optional, and best-effort.

### Evaluation and scoreboard

Evaluations copy synthetic labeled claims into evaluation records, keep them out of the live queue, and disable customer memory. The agent cannot query the handler labels through its tools. Evaluation claims do not pause for sign-off. The app computes decision agreement, payout accuracy (within one dollar), mistake cost, straight-through rate, model cost per claim, and elapsed time from saved data.

For a decided claim, the OpenRouter Jev Decisions endpoint grades the agent's explanation against the handler's reason and reference. Grades range from F (different/contradictory grounds) through C and B to A (same grounds/section with clearer, more customer-friendly expression). **An undecided copy is assigned F in code without calling Jev.** If Jev cannot grade a decided claim, it is stored as ungraded; an ungraded result is not the same as F. Therefore an F-heavy run can indicate many no-decisions, not just poor explanations.

An improvement round reviews evaluation misses and proposes a change to instructions/model/reasoning or the recipe. Human review gates changes. Subsequent evaluation and held-out scores are checked in code before a version is kept or rolled back. The held-out set is used for guardrail comparison, not as a model-visible prompt dataset.

## 6. Observability and operations

### What is recorded

- The claim page's **Agent at work** history records screening outcomes, model messages/tool calls, tool results/refusals, context sources, decisions, sent-back notes, errors, and memory save status.
- `model_calls` stores provider-reported token counts/cost; `work_times` records execution durations; runs and rounds store heartbeat, status, summary, stop reason, and evaluation metrics.
- Copilot turns persist working/paused/finished/stopped state, failures, model usage/cost, confirmation and cancellation reason. `copilot_steps` store each tool card's inputs, status, result/refusal, and sources.
- Lambda and AgentCore runtime output is sent to CloudWatch Logs. The health route is `/api/health`. Agent/runtime warnings and exceptions are useful for diagnosing a stopped run or turn.
- The AWS helper sets Lambda log-group retention to seven days. This is short-lived operational history, not a long-term audit archive.
- Langfuse callbacks are present in agent graphs, but tracing requires its keys/configuration. In the deployed environment inspected for this guide, runtime logs said the Langfuse client had no public key and was disabled. AgentCore OpenTelemetry is disabled in `agentcore/agentcore.json`. Do not describe Langfuse or OTel tracing as active in the current deployment.

### Operational recovery and known limits

- A heartbeat is emitted about once a minute. Work quiet for five minutes may be marked stopped; marking work stopped does not terminate a worker that is still running.
- A failed claim resume is logged by the runtime. A later dispatch can carry on eligible in-progress work once the heartbeat is stale. A send-back is committed before the backend attempts runtime resume; if that invocation fails, the note remains recorded, but the UI may need a reload/dispatch to show recovery.
- A Copilot turn can outlive the handler JWT. Its current limit is that unfinished turns become stopped after twenty minutes; there is no universal automatic reconciliation of every partial turn.
- A post-decision optional memory save can fail without undoing a decision/payment.
- A batch that exceeds AWS Lambda concurrency or provider rate limits can leave work incomplete. In the deployed account, a 25-claim evaluation previously hit the Lambda concurrency quota of 10; use low parallelism (about three agents) for a predictable demo and inspect no-decisions before interpreting evaluation quality.
- The API database and agent checkpoint database must point to the same PostgreSQL schema. Deployed Lambda uses the Supabase transaction pooler with per-request connections/no long-lived pool; LangGraph runtimes need PostgreSQL checkpoints.
- Evaluation/judge/model calls may incur provider costs. Check model availability and current usage before a live walkthrough.

### Verification snapshot

The repository's documented verification snapshot is dated November 5, 2026. It reports 843 Python tests, 178 frontend unit tests, and 32 Playwright browser tests, alongside lint/type checks, production dashboard and Docker builds, Linux container checks, and Lambda packaging checks. The full `npm run check` passed before the final development-tool patches; after those patches, frontend and browser checks were rerun while Python code/dependencies were unchanged. See [`VERIFICATION.md`](VERIFICATION.md) for the exact record. These tests use stub models and service stand-ins; they do not prove live model accuracy or validate the deployed AWS environment.

## 7. Deployment and development

### Local development

`npm run dev` starts five processes: FastAPI, claim agent, Copilot, context MCP server, and Vite dashboard. `docker compose up` runs four services because the backend container serves the built dashboard as well as the API. Local defaults use direct backend and MCP routes. Agents require PostgreSQL checkpoints for durable live execution; SQLite is supported by the backend/test path.

Useful commands:

```sh
npm ci
uv sync --locked
npm run dev
npm run build
npm run check
```

`npm run seed` **replaces this application's tables** with the synthetic dataset. Use it only against the dedicated demo database and only when you intend to reset the demo. Handler-account mapping can be changed without reseeding with `npm run configure:handlers`.

### Deployed AWS route

- Current demo URL: [Claims Workbench](https://uhg6str7jiz6la32s62owy42hq0brdtl.lambda-url.eu-west-2.on.aws/). Lambda-generated URLs can change if the function is recreated.
- `claimsworkbench-app` is the Python 3.12 Lambda backend plus the prebuilt dashboard. Its Function URL is public (`AuthType=NONE`); protected API routes still enforce Supabase handler JWTs or the agent API key. `/api/health` is intentionally public.
- `claimsworkbench-context` is a separate Python 3.12 Lambda behind an IAM-authenticated Function URL.
- `claimsworkbench_default_agent` and `claimsworkbench_default_copilot` are the AgentCore runtimes. The Lambda app invokes them using AWS IAM. AgentCore Identity supplies their named secrets; non-secret API/Gateway/Memory IDs come from runtime environment settings.
- The `claims-workbench-gateway` and targets (`claims-workbench-app`, `claims-workbench-context`) are provisioned/configured separately from `agentcore/agentcore.json` by the AWS helper workflow. Gateway target names use hyphens. The Gateway policy enforces target permissions and the payment cap; its role has only the required app-key/context invocation access.
- There is no public sign-up. Interviewers need a pre-created Supabase Auth account mapped to a demo handler; share access details separately from the repository.
- The deployed runtime settings currently include the Gateway URL and separate claim-agent/Copilot Memory IDs. Memory remains optional to the application logic and is best-effort.
- `npm run build` followed by `node tools/package-lambda.mjs` builds the backend and context ZIP files; it does not create AWS resources. The AgentCore CLI/CDK deployment is a separate operation. Supabase is seeded separately; Lambda does not seed on startup.

The detailed deployment instructions are in [`DEPLOYMENT.md`](DEPLOYMENT.md). The deployment scripts and notebook cells are conveniences for this account setup, not infrastructure-as-code for every external resource. Never put secret values, reviewer credentials, or live user data in the repository.

## 8. Five-minute interview walkthrough

1. **Start with the boundary:** explain synthetic data, the backend as system of record, and why model output cannot set a payout.
2. **Queue and evidence:** open a claim; show its story, policy, documents, history, and handler state.
3. **Run a small dispatch:** use concurrency around three. Show the screening result, tool/source steps, deterministic calculation, and persisted run summary.
4. **Human review:** show a held payout and either send it back with a note or sign it off. Point to the saved calculation and audit trail. Make clear payment is simulated.
5. **Copilot:** ask it to explain a claim, then ask for a sign-off. Show the confirmation card. A non-senior handler should be refused by backend authorization.
6. **Evaluation:** show the Scoreboard and explain the difference between decision accuracy, payout accuracy, cost of mistakes, judge grade, ungraded claims, and no-decisions.
7. **Close with trade-offs:** durable state and replay safety, model/provider variability, Lambda concurrency, current observability gaps, and documented failure-recovery limits.

Do not reseed before the interview once the queue and decisions are in the state you want to demonstrate. The repository's more detailed script is [`WALKTHROUGH.md`](WALKTHROUGH.md).

## 9. Interview questions to be ready for

**Why use a model at all if code decides payout?** The model handles unstructured evidence, retrieval choices, and an explainable recommendation. Deterministic code owns arithmetic, permissions, state transitions, and payment authorization.

**How do you resume after a worker failure?** LangGraph checkpoints on PostgreSQL use a stable claim thread ID. A retry/carry-on starts from saved graph state. Handler answers are persisted in the application record and fed back through a graph interrupt. Heartbeats distinguish live work from stale work.

**How do you prevent prompt injection?** The claim is screened before the claim model reads it; tools are scoped by runtime context; read-only policy retrieval is separated; the backend validates the final record. Screening is a probabilistic layer and is not a guarantee, so authorization and payout controls remain independent.

**Can the Copilot pay a claim on its own?** No. The model can request a sign-off card. Code checks role and held state, the handler explicitly confirms, and the backend rechecks the claim and uses its saved payout before writing the simulated payment.

**Why did an evaluation show many Fs?** An undecided copy is explicitly assigned F by code without invoking the judge. Judge API failures for decided claims are ungraded. Inspect the decision/status column and run health before drawing conclusions about explanation quality.

**What is not production-ready?** Synthetic rules/data, no real payment rails, no formal claim-accuracy certification, limited distributed tracing, best-effort memory, finite runtime recovery, the Copilot token/turn timeout behavior, and cloud concurrency limits. The guide and architecture note these rather than implying production readiness.

**What is your contribution?** Explain accurately which foundation was adapted, what you personally changed/configured, how the AWS deployment was assembled, and how you validated it. Keep the attribution in [`NOTICE.md`](../NOTICE.md); do not claim the entire inherited foundation as original work.

## 10. Source map

| Topic                                 | Source files                                                                                              |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| API, lifecycle, authorization         | `backend/main.py`, `backend/dependencies.py`, `backend/auth.py`, `backend/records.py`                     |
| Payout and scoring rules              | `backend/payout.py`, `backend/scoring.py`, `backend/runs.py`, `backend/judge.py`                          |
| Claim graph, retries, dispatch        | `agent/harness.py`, `agent/dispatcher.py`, `agent/work.py`, `agent/checkpoints.py`                        |
| Copilot graph and tools               | `agent/copilot/graph.py`, `agent/copilot/tools.py`, `agent/copilot/turns.py`, `backend/copilot.py`        |
| Context tools and source files        | `context/server.py`, `context/files.py`, `context/*.md`, `context/*.yaml`                                 |
| Runtime identity and AWS policies     | `agent/identity.py`, `agentcore/agentcore.json`, `agentcore/cdk/lib/cdk-stack.ts`, `runtime/*.json`       |
| Dashboard and API client              | `dashboard/src/App.tsx`, `dashboard/src/api.ts`, `dashboard/src/auth.ts`, `dashboard/src/pages/`          |
| Local/deployed operation              | `compose.yaml`, `Dockerfile`, `tools/package-lambda.mjs`, `helper/week3day4_aws.py`, `docs/DEPLOYMENT.md` |
| Existing verification and limitations | `docs/VERIFICATION.md`, `docs/ARCHITECTURE.md`, `docs/WALKTHROUGH.md`                                     |
