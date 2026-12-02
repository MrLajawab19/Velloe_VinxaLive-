# Transcription Latency Measurements

Lag is measured as `wallClockElapsedMs - transcriptEndMs` from first audio chunk sent.

| Timestamp                | Provider | Fixture    | Samples | p50 (ms) | p95 (ms) | Max (ms) | Notes                                                         |
| ------------------------ | -------- | ---------- | ------: | -------: | -------: | -------: | ------------------------------------------------------------- |
| 2026-12-02T13:54:13.662Z | mock     | sample.wav |      71 |    -4688 |     -408 |     -106 | Mock fixture replay (synthetic timeline, not real speech lag) |
