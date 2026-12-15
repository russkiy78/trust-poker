// SPDX-License-Identifier: MIT OR Apache-2.0
import { log, useLog } from './log';

export function LogView() {
  const entries = useLog();
  return (
    <section className="log">
      <h3>
        Log <button onClick={() => log.clear()}>clear</button>
      </h3>
      <ol>
        {[...entries].reverse().map((e) => (
          <li key={e.id} className={`log-${e.kind} ${e.status ?? ''}`}>
            <span className="muted">{e.time.toLocaleTimeString()}</span> [{e.kind}] {e.text}
            {e.status && ` · ${e.status}`}
            {e.gasUsed !== undefined && ` · gas ${e.gasUsed.toLocaleString('en-US')}`}
            {e.provingMs !== undefined && ` · proving ${(e.provingMs / 1000).toFixed(1)} s`}
          </li>
        ))}
      </ol>
    </section>
  );
}
