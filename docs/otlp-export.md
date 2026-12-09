# Exporting traces to OpenTelemetry

Export one recorded RayTrace turn as an OTLP/JSON trace:

```sh
raytrace export <trace-id> --format otlp --output trace.json
```

The output is an OTLP `ExportTraceServiceRequest`. Each trace contains a root
span, model request spans and tool spans. Model spans include model, token and
cost information when available. Tool spans include observed process and file
confirmation events when RayTrace has that evidence. Snapshot file changes and
available file, network and DNS activity facts are exported as events. The local
store does not currently expose per-call network activity facts, so these events
are only present where the evidence store supplies them. IDs are stable across
exports. Prompt text, tool arguments and tool results are not included.

To send the same export to an OTLP/HTTP receiver, set the endpoint. Both the
full traces URL and the collector's base URL work; a base gets `/v1/traces`:

```sh
RAYTRACE_OTLP_ENDPOINT=http://localhost:4318 raytrace export <trace-id> --format otlp
```

Spans carry the kinds a viewer nests on (`SERVER` for the session, `CLIENT` for
the model and tool calls it made) and a status, so a failed turn, a call that
exited non-zero or a call the sandbox never observed shows as an error rather
than as a healthy span. A connection the sandbox recorded for a call is a
`connect host:port` span under that call (`server.address`, `server.port`,
`network.peer.address`), and is an error when the egress policy refused it.
Model spans follow the OpenTelemetry GenAI conventions:
`gen_ai.operation.name`, `gen_ai.system`, `gen_ai.request.model`,
`gen_ai.response.model`, `gen_ai.usage.input_tokens`,
`gen_ai.usage.output_tokens`, plus `raytrace.cost.usd` and `raytrace.trace.id`.
Token counts are 32-bit ints, as the conventions type them; only the 64-bit
longs (process ids, exit codes, line counts) travel as decimal strings.

The POST carries the export as `application/json` and nothing else: no API
token, no sandbox token, no cookie. `stdout` stays the export itself, so a
pipeline still receives clean JSON; the note that it was delivered goes to
`stderr`. A refused request, an HTTP error or rejected spans fail the command with
a message naming the endpoint's origin and path — never the URL's query, which a
collector URL can use for a credential.

For a local Jaeger example, start its all-in-one image and send an export:

```sh
docker run --rm --name jaeger -p 16686:16686 -p 4318:4318 jaegertracing/all-in-one:1.76.0
```

In another terminal, run the endpoint command above. Open
http://localhost:16686, select the `raytrace` service and search for traces:
the session is the root span, each model call and tool call nests under it, and
a failed call is marked as an error. Grafana Tempo works the same way — point
its OTLP receiver at `localhost:4318` and query the `raytrace` service.
The endpoint receives trace metadata, including tool names, process IDs, file
paths and network destinations when available;
only send it to a receiver you trust. The endpoint is contacted during export,
not continuously while a session runs. A failed request or rejected spans cause
the command to fail. If `--output` is supplied, the file is written first and
remains available after a delivery failure; existing files are never overwritten.
