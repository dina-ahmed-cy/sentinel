# Solution design: real-time financial fraud detection for a bank

**What this is:** the course project of Udacity's *Software Architecture Patterns* course, "Real-Time Financial Fraud Detection - Solution Design". The brief asks for a real-time, cloud-native fraud detection architecture for a bank that balances low latency, high throughput, compliance, observability and elastic scaling. This document is the design. It shows how the layered, event-driven, microservices and cloud-native patterns apply.

Section 11 maps the design to the slice that [Sentinel Lite](../README.md) actually implements and measures.

**Numbers:** every number in sections 2-10 is a design target or an assumption for a mid-sized bank, not a measurement. Measured numbers for the implemented slice are only in [performance.md](performance.md).

## 1. Context and problem

When a card is used, the card network asks the issuing bank to authorize the payment. The bank must answer within the network's time budget, typically a few hundred milliseconds end to end. Fraud screening has only a part of that budget.

The bank needs to:

1. Decide in real time whether to approve, step up (challenge) or decline each card transaction, from rules and a machine-learning model.
2. Raise cases for fraud analysts and notify customers.
3. Learn from outcomes: chargebacks and analyst labels feed model retraining.

All of this must meet PCI DSS and local banking regulation, be explainable to auditors, and keep running when parts fail.

## 2. Requirements

### Functional

- **F1** Score every authorization request and return `approve`, `challenge` or `decline` with reason codes.
- **F2** Compute behavioural features in real time, for example spend velocity per card in the last 1 minute, 1 hour and 24 hours, and distance from the last transaction.
- **F3** Run versioned business rules that analysts can change without a code deploy.
- **F4** Create a case for each declined or challenged transaction, and let analysts label outcomes.
- **F5** Notify customers (push or SMS) on a decline or challenge.
- **F6** Replay historical transactions to back-test new rules and models.
- **F7** Keep an immutable audit trail of every decision, with the inputs, model version and rule version used.

### Non-functional (design targets)

| Quality | Target | Why it matters |
| --- | --- | --- |
| Latency | Scoring p99 under 50 ms inside the bank; total authorization p99 under 150 ms | Must fit in the network's authorization window |
| Throughput | 3,000 authorizations per second sustained, 10,000 per second peak (sales events) | Peaks are several times the average |
| Availability | 99.99% for the authorization path; fail open or closed by policy when scoring is down | A scoring outage must not stop all payments |
| Compliance | PCI DSS scope kept minimal; data residency in the bank's region; 7-year audit retention | Regulatory |
| Observability | Every decision traceable end to end; model drift monitored | Incident response and audit |
| Elasticity | Scale out within minutes for peaks; scale in to save cost | Cost and peaks |

## 3. Architecture overview

The design splits into two paths:

- **Hot path (synchronous):** scores the authorization within the latency budget.
- **Event backbone (asynchronous):** carries every decision to the consumers that do not need to be on the critical path. These are case management, notifications, the audit store, feature updates and analytics.

```mermaid
flowchart LR
  net([Card network]) --> gw[Authorization Gateway]
  subgraph hot["Hot path, synchronous, under 50 ms"]
    gw --> fs[Fraud Scoring Service]
    fs --> feat[(Online feature store<br/>ElastiCache / DynamoDB)]
    fs --> rules[Rules Engine]
    fs --> model[Model inference<br/>in-process or SageMaker endpoint]
  end
  fs -->|decision| gw --> net
  fs -->|DecisionMade event| bus[(Event backbone<br/>Amazon MSK or Kinesis)]
  gw -->|AuthorizationRequested event| bus
  subgraph async["Asynchronous consumers"]
    fu[Feature Updater]
    cm[Case Management]
    nt[Notification Service]
    au[Audit Writer]
    lake[Data lake writer]
  end
  bus --> fu --> feat
  bus --> cm --> casesdb[(Cases DB<br/>Aurora PostgreSQL)]
  bus --> nt --> sns[(SNS / Pinpoint)]
  bus --> au --> audit[(Audit store<br/>S3 Object Lock)]
  bus --> lake --> s3[(S3 data lake)]
  s3 --> train[Model training pipeline<br/>SageMaker] --> reg[(Model registry)] --> model
  analysts([Fraud analysts]) --> cm
```

## 4. Pattern 1: microservices (bounded contexts)

Each service owns one business capability and its own data. Services never share databases.

| Service | Responsibility | Owns | Scaling profile |
| --- | --- | --- | --- |
| Authorization Gateway | Network protocol (ISO 8583) translation, tokenization at the edge, timeout and fallback policy | - | CPU-light, latency-critical |
| Fraud Scoring | Assemble features, run rules and the model, return the decision | Decision log (write path) | CPU-heavy, latency-critical |
| Rules Engine | Versioned rule sets edited by analysts, evaluated in-process by the scoring service from a cached snapshot | Rule repository | Read-mostly |
| Feature Updater | Streaming aggregation of velocity features | Online feature store | Stream throughput |
| Case Management | Cases, analyst workflow, labels | Cases DB | Low volume, human-facing |
| Notification | Customer messages, with deduplication and rate limits | Notification log | Bursty |
| Audit Writer | Immutable decision records | Audit store | Write-only |
| Model Platform | Training, evaluation, registry, deployment | Model registry | Batch |

Why microservices here:

- The hot path and the human-facing case tool have very different latency, scaling and release needs.
- Separating them lets the scoring service be released and scaled on its own, and keeps the PCI scope small: only the gateway sees card numbers.

The cost is more operational surface: more deployments, more network calls and distributed failure modes. Section 9 addresses this with the event backbone, timeouts and fallbacks.

## 5. Pattern 2: event-driven architecture

- **Event backbone:** Amazon MSK (Kafka) or Kinesis Data Streams, partitioned by card token. This keeps every event of one card in order, so velocity features are correct.
- **Events:** `AuthorizationRequested`, `DecisionMade`, `CaseOpened`, `CaseLabelled`, `ChargebackReceived`, `ModelPromoted`. Each is versioned, with a schema in a schema registry.
- **Why events:**
  - New consumers (analytics, a new notification channel) are added without touching the hot path.
  - Bursts are absorbed by the log.
  - The log can be replayed for back-testing (F6) and for rebuilding the feature store.
- **Choreography for the asynchronous side:** case management, notifications and audit react to `DecisionMade` on their own. No central orchestrator sits on the critical path.
- **CQRS:** the scoring service writes decisions. Read models (the analyst case view, customer history) are built by consumers of the event stream.
- **Reliability:**
  - At-least-once delivery, with idempotent consumers keyed by transaction id.
  - Dead-letter topics for poison events.
  - A transactional outbox in the scoring service, so a decision is never stored without its event (or the other way round).

The hot path itself stays synchronous (request and response). Authorization needs an answer now, so only the reactions to the decision are asynchronous. This mix is a deliberate trade-off; see section 10.

## 6. Pattern 3: layered architecture inside each service

Every service uses the same internal layers, so engineers can move between services easily:

1. **Interface layer:** gRPC, REST or event consumers; input validation; authentication.
2. **Application layer:** use cases, for example "score authorization" or "open case"; transactions and orchestration.
3. **Domain layer:** rules, scoring policy and the fallback policy, as pure code with no I/O. Unit-tested and deterministic, which auditors value.
4. **Infrastructure layer:** adapters for the feature store, the model endpoint, the event bus and databases. Ports keep the domain independent of AWS, which allows local testing and replay.

## 7. Pattern 4: cloud-native on AWS

| Concern | Design |
| --- | --- |
| Compute | Containers on Amazon EKS or ECS on Fargate, across 3 Availability Zones. The scoring service runs with CPU requests sized for inference. |
| Elastic scaling | Horizontal autoscaling on CPU and on requests per second for the hot path, and on consumer lag for asynchronous consumers (KEDA or ECS target tracking on the backbone lag metric). Scheduled pre-scaling before known peaks. |
| Managed services | MSK or Kinesis, DynamoDB or ElastiCache (online features), Aurora PostgreSQL (cases), S3 (lake and audit), SageMaker (training and optional serving) |
| Configuration | Twelve-factor: environment and AWS AppConfig for rule thresholds and feature flags; Secrets Manager for credentials; KMS for keys |
| Infrastructure as code | Terraform or CloudFormation/CDK, with a pipeline per service and blue/green or canary releases. Model releases go through shadow mode first. |
| Resilience | Multi-AZ everywhere; timeouts and circuit breakers on every hot-path call. If the model times out, rules alone decide, under a policy agreed with risk. Bulkheads keep replay and back-testing on separate capacity from live scoring. |

### Latency budget for the hot path (target)

| Step | Budget |
| --- | --- |
| Gateway parse, tokenize, route | 5 ms |
| Feature fetch (one batched read from the in-memory store) | 5 ms |
| Rules evaluation (in-process, cached rule snapshot) | 2 ms |
| Model inference (in-process, gradient-boosted trees or a small network) | 10 ms |
| Decision, outbox write, response | 8 ms |
| Headroom | 20 ms |
| **Total scoring p99** | **under 50 ms** |

Model inference is CPU-bound. Inside a Node.js service it must run on worker threads, not on the event loop, or every other request waits behind it. This is exactly the effect measured in [performance.md](performance.md).

## 8. Data architecture

| Data | Store | Notes |
| --- | --- | --- |
| Online features (velocity counters, last location) | ElastiCache for Redis or DynamoDB with DAX | Single-digit-millisecond reads; time-to-live on windows |
| Decision log and outbox | DynamoDB, partitioned by transaction id | Conditional writes give idempotency |
| Cases | Aurora PostgreSQL | Relational workflow and reporting |
| Audit trail | S3 with Object Lock (WORM), 7-year retention | Immutable; queried with Athena |
| Data lake | S3 (Parquet), Glue catalog | Training data, back-testing, analytics |
| Model registry | SageMaker Model Registry | Versioned models with lineage |

**Batch versus streaming:**
- Streaming feeds the online features and alerts.
- Batch (daily) jobs build training sets and the offline features.
- Feature definitions are shared, so online and offline values match and there is no training-serving skew.

## 9. Compliance, security and observability

**Compliance and security**
- **PCI DSS scope:**
  - The gateway tokenizes the card number at the edge. Every other service sees only tokens, which keeps them out of PCI cardholder-data scope.
  - Network segmentation: the gateway sits in its own subnets and security groups.
- **Encryption:** KMS keys at rest for every store, TLS in transit, and mTLS between services.
- **Access:** one IAM role per service with least privilege; a separate audit account receives CloudTrail logs.
- **Explainability:** each decision stores its reason codes, the rule set version and the model version (F7). Auditors and customers can be told why a transaction was declined.
- **Data residency:** all stores stay in the bank's region, and the backups do too.

**Observability**
- OpenTelemetry tracing from the gateway through scoring and into event consumers, with the trace id carried in event headers.
- SLOs on scoring p99 latency and on the error rate, with burn-rate alarms.
- Business metrics: decline rate and challenge rate per merchant category. A sudden change is often a fraud attack or a broken rule.
- Model monitoring: feature drift and score distribution drift, and the precision and recall of labelled outcomes over time.
- Runtime health: event-loop delay or CPU saturation per scoring instance, and consumer lag per topic.

## 10. Key trade-offs

| Decision | Chosen | Rejected alternative | Reason |
| --- | --- | --- | --- |
| Hot path style | Synchronous request and response | Fully asynchronous scoring | Authorization needs an immediate answer |
| Reactions to decisions | Events (choreography) | Synchronous calls from scoring | Keeps the hot path short and lets consumers fail independently |
| Model serving | In-process inference on worker threads; managed endpoint for large models | Always a remote model endpoint | A network hop costs a large share of the latency budget |
| Event backbone | MSK or Kinesis (ordered per card) | SQS | Ordering per key and replay are needed for features and back-testing |
| Fallback when the model is down | Rules-only decision | Decline all, or approve all | Balances fraud loss against customer impact; the policy is owned by risk |
| Consistency | Eventual consistency for cases and analytics; strong only for the decision record | Distributed transactions | Simpler and faster; the outbox guarantees no lost events |

## 11. What Sentinel Lite implements from this design

Sentinel Lite is a small, runnable slice. It demonstrates the patterns and measures the Node.js scoring concern from section 7. It does not implement the full bank system.

| Design element | In Sentinel Lite | Where |
| --- | --- | --- |
| Separate services, communicating through events | `api` and `scorer`, through SQS | [architecture.md, section 3.3](architecture.md#33-microservices-implemented-deployed) |
| Layered services with a pure domain | Presentation, application, domain and infrastructure layers; boundary check | [architecture.md, section 3.1](architecture.md#31-layered-architecture-implemented) |
| Idempotent consumers, dead-letter handling | Conditional writes, DLQ after 3 receives | [architecture.md, section 3.2](architecture.md#32-event-driven-architecture-implemented-deployed) |
| Rules plus a model, with reason codes | Rules (0-60) plus a synthetic CPU model (0-40), with reasons | [`src/scorer/domain/`](../src/scorer/domain/) |
| CPU-bound inference off the event loop | `worker_threads` pool, measured | [performance.md](performance.md) |
| Replay for back-testing | Streamed CSV replay from S3 | [`src/scorer/imports/import.service.ts`](../src/scorer/imports/import.service.ts) |
| Twelve-factor config, Secrets Manager, IaC, health checks, logs, alarms | Yes | [aws.md](aws.md) |
| **Differences** | | |
| Synchronous hot path | **Not implemented.** Sentinel scores asynchronously (`202`, then read the decision), because the demo focuses on the event-driven side. | - |
| Kafka/Kinesis, feature store, case management, notifications to customers, SageMaker, multi-AZ autoscaling, mTLS, tokenization | **Not implemented** (design only) | - |
| Real fraud model and real card data | **Not used.** Synthetic model, synthetic data. | [architecture.md, section 1](architecture.md#1-what-the-system-does) |
