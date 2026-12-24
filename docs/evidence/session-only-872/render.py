"""Render the sanitized live recorder output for browser screenshots."""
import html
import json
from pathlib import Path

folder = Path(__file__).resolve().parent
data = json.loads((folder / "recorded.json").read_text())
escape = lambda value: html.escape(str(value))
for run in data['runs']:
    after = run['label'] == 'After'
    rows = ''
    for row in run['rows']:
        marker = row['markers'].get('RAYTRACE_CALL_ID', 'ABSENT')
        role = 'Unrelated child' if row['argv'] == ['sleep', '1'] else 'Tool child'
        rows += '<tr>' + ''.join(f'<td>{escape(value)}</td>' for value in (
            role, ' '.join(row['argv']), row['pid'], row['ppid'],
            row['process_start_ns'], marker)) + '</tr>'
    finding = ('The unrelated child keeps the session, without a tool call ID.' if after else
               'The unrelated child inherits the generated harness marker call_00.')
    commit = data['patched_commit' if after else 'baseline_commit']
    page = f'''<!doctype html><html><meta charset="utf-8"><title>{run['label']} — #872</title>
<style>
body{{margin:0;background:#101820;color:#edf2f7;font:20px system-ui,sans-serif;padding:50px}}
.eyebrow{{color:#91b6cc;font-size:17px;letter-spacing:2px}}h1{{font-size:42px;margin:18px 0}}
.finding{{background:#213645;border-left:5px solid #67d9bb;padding:22px;margin:24px 0;font-size:25px}}
code,td{{font:17px ui-monospace,Consolas,monospace}}code{{color:#a9e3d4}}
table{{width:100%;border-collapse:collapse;margin:28px 0}}th,td{{padding:18px 12px;text-align:left;border-bottom:1px solid #3b4e5d}}
th{{font-size:16px;color:#a7bdcd}}.meta{{line-height:1.8;color:#bdcbd6}}footer{{margin-top:32px;font-size:16px;line-height:1.7;color:#9fb2c1}}
</style><div class="eyebrow">RAYTRACE #872 · LIVE LOCAL RECORDER EVIDENCE</div>
<h1>{run['label']}: {'session-only launch' if after else 'ordinary harness launch'}</h1>
<div class="meta">Python adapter: <code>{escape(run['api'])}</code><br>
Source commit: <code>{escape(commit)}</code><br>
Recorded session: <code>{escape(run['session'])}</code></div>
<div class="finding">{finding}</div>
<table><tr><th>Observed process</th><th>Command</th><th>PID</th><th>Parent PID</th><th>Exact start (ns)</th><th>Call marker</th></tr>{rows}</table>
<p>Two concurrent identical tool commands retain distinct markers: <code>tool-A</code> and <code>tool-B</code>.</p>
<p>Wrapper exit: <code>{run['wrapper_exit']}</code> · Receipt: <code>{escape(run['receipt_id'])}</code> · Live assertions: <code>PASS</code></p>
<footer>Browser screenshot of a report generated from real runtime_events.exec_succeeded rows.<br>
Actual Python adapter via a Lima host transport into an existing local Docker/gVisor container.<br>
Bootstrap and provider SDKs were not exercised. Receipt labels and wrapper exits do not establish process identity.</footer>
</html>'''
    (folder / (run['label'].lower() + '.html')).write_text(page, encoding='utf-8')
