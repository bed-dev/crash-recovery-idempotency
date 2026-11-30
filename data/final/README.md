# Experimental Data

This directory contains the raw experimental measurements from 175 controlled crash-and-retry trials.

## Files

| File | Records | Size | SHA-256 Checksum |
|------|---------|------|------------------|
| `crash-recovery-design-a.jsonl` | 65 | 242 KB | `fa3b381fc5d9e55b...` |
| `crash-recovery-design-b.jsonl` | 65 | 277 KB | `19c877dcca44cf44...` |
| `crash-recovery-design-c.jsonl` | 45 | 199 KB | `461c00867619feb8...` |

## Data Format

Each line is a JSON object representing one complete trial:

```json
{
  "runId": "run_20261128T211600_design-a_cond-1_rep-01",
  "requestId": "req_8f7e3a9c-4b2d-4e9f-a1c8-d3f5e6b7c8d9",
  "design": "A",
  "checkpoint": "before_effect_commit",
  "repetition": 1,
  "condition": 1,
  "crashed": true,
  "exitSignal": "SIGKILL",
  "counterBefore": 0,
  "counterAfter": 1,
  "effectCount": 1,
  "completionCount": 0,
  "duplicateEffect": false,
  "retryResponse": {
    "status": 200,
    "body": {"requestId": "req_...", "value": 1}
  },
  "originalResultRecovered": true,
  "stableReplay": null,
  "completedNormally": true
}
```

## Field Definitions

| Field | Type | Description |
|-------|------|-------------|
| `runId` | string | Unique run identifier from frozen schedule |
| `requestId` | string | UUID request identifier (reused across retry) |
| `design` | string | A, B, or C |
| `checkpoint` | string | Named crash point or "none" for controls |
| `crashed` | boolean | Whether SIGKILL was sent |
| `counterBefore` | number | Counter value before trial (always 0) |
| `counterAfter` | number | Final counter value (1 or 2) |
| `effectCount` | number | Rows in effects table with this request_id |
| `completionCount` | number | Completions found (0 or 1; always 0 for Design A) |
| `duplicateEffect` | boolean | effectCount > 1 |
| `retryResponse.status` | number | HTTP status of retry (always 200) |
| `retryResponse.body.value` | number | Returned counter value |
| `originalResultRecovered` | boolean | Did retry return expected value 1? |
| `stableReplay` | boolean\|null | Did retry match stored result? (null if no prior result) |
| `completedNormally` | boolean | Trial finished without technical failures |

## Summary Statistics

### Overall

- **Total trials**: 175
- **Crashes**: 160
- **Controls**: 15
- **Technical failures**: 0
- **Duplicate effects**: 60 (34.3%)
- **Original result recovered**: 115 (65.7%)
- **Stable replay** (where measurable): 55/55 (100%)

### By Design

| Design | Trials | Duplicates | Duplicate Rate | Recovery Rate |
|--------|--------|------------|----------------|---------------|
| A | 65 | 40 | 61.5% | 38.5% |
| B | 65 | 20 | 30.8% | 69.2% |
| C | 45 | 0 | 0% | 100% |

### By Checkpoint

| Design | Checkpoint | n | Duplicates | Recovery |
|--------|------------|---|------------|----------|
| A | before_effect_commit | 20 | 0 | 20 |
| A | after_effect, before_memory | 20 | 20 | 0 |
| A | after_memory, before_response | 20 | 20 | 0 |
| A | control | 5 | 0 | 5 |
| B | before_effect_commit | 20 | 0 | 20 |
| B | after_effect_commit | 20 | 20 | 0 |
| B | after_completion_commit | 20 | 0 | 20 |
| B | control | 5 | 0 | 5 |
| C | before_atomic_commit | 20 | 0 | 20 |
| C | after_atomic, before_response | 20 | 0 | 20 |
| C | control | 5 | 0 | 5 |

## Data Integrity

All 175 records satisfy:
- ✅ Unique run IDs and request IDs
- ✅ `counterAfter == counterBefore + sum(effect amounts)`
- ✅ `effectCount` matches actual effect table rows
- ✅ `completionCount` matches actual completion table rows
- ✅ `duplicateEffect == (effectCount > 1)`
- ✅ `completedNormally == true` (no technical failures)
- ✅ All use frozen source fingerprint `6eb2e3fb...`

## Reproducibility

To independently verify the analysis:

```bash
# Recalculate all metrics from raw JSONL
node --import tsx src/analysis/final-analysis.ts

# Verify checksums
sha256sum data/final/*.jsonl
```

## Notes

- **Design A completionCount**: Always 0 (by design; memory-only state not persisted)
- **stableReplay null values**: No prior completed result existed for direct comparison (pre-commit crashes, fresh executions)
- **All HTTP 200**: Every retry returned success, including the 60 with duplicate effects
- **Sequential execution**: Trials ran one at a time; no concurrent requests in main dataset
- **Pilot data**: Separate 49-record pilot dataset in `data/pilot/` not included in final 175
