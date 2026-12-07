# Feed alias rollout

Feed aliases use two storage layers: canonical feed shards and the client-readable
`feeds/source-aliases.json` map. They cannot be updated atomically, so the rollout
uses this order:

1. Upload the canonical manifest and all canonical item objects.
2. Move the source metadata to the canonical source file, retaining every requested URL.
3. Publish `feeds/source-aliases.json` to R2.
4. Read the published map back and validate it against the metadata-derived map.
5. Keep the legacy manifest and item prefix while old clients are still deployed.
6. After rollout confirmation, run the cleanup operation separately. It is dry-run by default.

The ingest path never deletes a legacy shard. Cleanup verifies every canonical manifest,
its item objects, the published map, and fan-in mappings before deleting anything.
It is idempotent: a second successful run is a no-op.
