/** CPU and memory of a process and of the whole host, from Linux /proc. */

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

const TICKS_PER_SECOND = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }));

/** utime + stime of a /proc stat line, in seconds. */
function cpuSeconds(stat: string): number {
  // The command name may contain spaces, so count fields after its ")".
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return (Number(fields[11]) + Number(fields[12])) / TICKS_PER_SECOND;
}

interface Snapshot {
  at: number;
  process: number;
  threads: Map<string, number>;
  hostBusy: number;
  hostTotal: number;
}

function snapshot(pid: number): Snapshot {
  const threads = new Map<string, number>();
  for (const tid of readdirSync(`/proc/${pid}/task`)) {
    try {
      threads.set(tid, cpuSeconds(readFileSync(`/proc/${pid}/task/${tid}/stat`, 'utf8')));
    } catch {
      // The thread ended between the listing and the read.
    }
  }
  const host = (readFileSync('/proc/stat', 'utf8').split('\n')[0] ?? '')
    .trim()
    .split(/\s+/)
    .slice(1, 9)
    .map(Number);
  const total = host.reduce((a, b) => a + b, 0);
  const idle = (host[3] ?? 0) + (host[4] ?? 0);
  return {
    at: performance.now(),
    process: cpuSeconds(readFileSync(`/proc/${pid}/stat`, 'utf8')),
    threads,
    hostBusy: total - idle,
    hostTotal: total,
  };
}

export interface ServerLoad {
  /** The whole server process, in percent of one core. */
  cpuPercent: number;
  /**
   * The busiest thread, in percent of one core. A mediasoup worker is a single
   * thread, so 100 here is the ceiling of one worker.
   */
  busiestThreadPercent: number;
  rssMiB: number;
  /** All cores of the machine, test browsers included. */
  hostCpuPercent: number;
}

/** Start measuring; the returned function ends the window and reports it. */
export function measureServer(pid: number): () => ServerLoad {
  const start = snapshot(pid);
  return () => {
    const end = snapshot(pid);
    const seconds = (end.at - start.at) / 1000;
    const busiest = Math.max(
      ...[...end.threads].map(([tid, cpu]) => cpu - (start.threads.get(tid) ?? 0)),
    );
    const rss = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1];
    return {
      cpuPercent: ((end.process - start.process) / seconds) * 100,
      busiestThreadPercent: (busiest / seconds) * 100,
      rssMiB: Number(rss) / 1024,
      hostCpuPercent: ((end.hostBusy - start.hostBusy) / (end.hostTotal - start.hostTotal)) * 100,
    };
  };
}
