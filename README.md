# Crash Recovery Idempotency Study

Experimental comparison of three duplicate request protection mechanisms under controlled application-process crashes.

## Overview

This repository contains the implementation and data for a controlled study examining how memory-only deduplication, separately committed completion records, and atomic completion records affect duplicate business effects when an API server crashes between database commit and HTTP response.

## Quick Start

```bash
npm install
cp .env.example .env
# Configure PostgreSQL connection in .env

# Initialize schema
npm run db:init

# Run tests
npm run test:unit
npm run test:integration
```

## Architecture

- **Node.js v26.13.1** HTTP API server
- **PostgreSQL 17** with ACID durability
- **Three experimental designs** for duplicate prevention
- **Deterministic crash injection** at specific checkpoints

## Experimental Results

Final dataset: 175 controlled trials (160 crash experiments + 15 controls)

**Design A: Memory-Only Deduplication (65 trials)**
- Pre-commit crashes: 0/20 duplicates, 20/20 recovered original
- Post-commit crashes: 40/40 duplicates, 0/40 recovered original

**Design B: Separate Transactions (65 trials)**
- Pre-commit crashes: 0/20 duplicates, 20/20 recovered original
- Between commits: 20/20 duplicates, 0/20 recovered original
- Post-completion: 0/20 duplicates, 20/20 recovered original

**Design C: Atomic Transactions (45 trials)**
- Pre-commit crashes: 0/20 duplicates, 20/20 recovered original
- Post-commit crashes: 0/20 duplicates, 20/20 recovered original

**Key Finding**: Atomic transactions (Design C) eliminated duplicate effects across all checkpoints. Memory-only and separate-transaction designs exhibited observable duplicate-effect windows when crashes occurred after business commit but before completion state became durable.

Raw data: `data/final/*.jsonl` (175 complete JSONL records)

## Repository Structure

```
├── src/
│   ├── server.ts           # HTTP server entry point
│   ├── common/             # Request validation and hashing
│   ├── database/           # PostgreSQL operations
│   ├── experiments/        # Three design implementations
│   ├── controller/         # Crash injection controller
│   └── analysis/           # Data analysis scripts
├── data/
│   ├── pilot/              # Exploratory trials
│   └── final/              # 175 final experimental records
├── configs/                # Experimental schedules
└── schema.sql              # Database schema
```

## Running Experiments

**Warning**: Experiments use SIGKILL to terminate processes. Run only against isolated test databases.

```bash
# Setup test database
npm run db:test:create
npm run db:test:init

# Run pilot experiments
npm run experiment:pilot        # Design B
npm run experiment:pilot:a      # Design A  
npm run experiment:pilot:c      # Design C
```

## Analysis

Reproduce figures and analysis:

```bash
node --import tsx src/analysis/final-analysis.ts
```

Generates:
- Duplicate effect rates by condition
- Counter distributions
- Outcome comparison matrix
- Original result recovery rates
- Transaction timeline visualization

## Environment

- Arch Linux x86_64
- Node.js v26.13.1
- PostgreSQL 17.12 (Docker)
- Deterministic crash injection via SIGKILL

## License

MIT
