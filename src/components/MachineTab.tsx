import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Clock3,
  Cpu,
  Gauge,
  Loader2,
  MemoryStick,
  Network,
  Pause,
  Play,
  RefreshCw,
  Search,
  Server,
} from 'lucide-react';
import { orcaApi, type MachineSnapshot } from '../lib/orca';

const REFRESH_MS = 2_000;

type SortKey = 'cpu' | 'mem' | 'rss' | 'pid';

type HistoryPoint = {
  at: string;
  cpu: number;
  mem: number;
  load: number;
  rx: number;
  tx: number;
};

const SORTS: { id: SortKey; label: string }[] = [
  { id: 'cpu', label: 'CPU' },
  { id: 'mem', label: 'MEM' },
  { id: 'rss', label: 'RES' },
  { id: 'pid', label: 'PID' },
];

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

function formatUptime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '-';
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

function usageTone(usage: number) {
  if (usage >= 85) return 'hot';
  if (usage >= 60) return 'warm';
  return 'cool';
}

function formatUsage(usage: number) {
  if (!Number.isFinite(usage)) return '0%';
  return `${usage >= 10 ? usage.toFixed(0) : usage.toFixed(1)}%`;
}

function formatRate(bytesPerSec: number) {
  return `${formatBytes(bytesPerSec)}/s`;
}

function niceMax(value: number) {
  const safe = Math.max(1, value);
  const magnitude = 10 ** Math.floor(Math.log10(safe));
  for (const factor of [1, 2, 5, 10]) {
    if (safe <= magnitude * factor) return magnitude * factor;
  }
  return safe;
}

export function MachineTab() {
  const [snapshot, setSnapshot] = useState<MachineSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [paused, setPaused] = useState(false);
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>('cpu');
  const [history, setHistory] = useState<HistoryPoint[]>([]);
  const pausedRef = useRef(paused);
  const wasPausedRef = useRef(false);
  pausedRef.current = paused;

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const next = await orcaApi.system();
      if (!next.ok) throw new Error(next.error || '머신 상태를 읽지 못했어요.');
      setSnapshot(next);
      setHistory((previous) => {
        if (previous.length && previous[previous.length - 1].at === next.fetchedAt) {
          return previous;
        }
        return [
          ...previous,
          {
            at: next.fetchedAt,
            cpu: next.cpu,
            mem: next.memory.percent,
            load: next.load[0] || 0,
            rx: next.network?.rxPerSec || 0,
            tx: next.network?.txPerSec || 0,
          },
        ].slice(-90);
      });
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '머신 상태를 읽지 못했어요.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let closed = false;
    let timer = 0;
    const poll = () => {
      if (closed) return;
      timer = window.setTimeout(() => {
        void (async () => {
          if (closed) return;
          if (document.visibilityState === 'visible' && !pausedRef.current) {
            await load(true);
          }
          poll();
        })();
      }, REFRESH_MS);
    };
    void load().then(() => {
      if (!closed) poll();
    });
    return () => {
      closed = true;
      window.clearTimeout(timer);
    };
  }, [load]);

  useEffect(() => {
    if (wasPausedRef.current && !paused) void load(true);
    wasPausedRef.current = paused;
  }, [paused, load]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const list = (snapshot?.processes || []).filter((proc) => {
      if (!needle) return true;
      return `${proc.pid} ${proc.command} ${proc.args}`.toLowerCase().includes(needle);
    });
    return [...list].sort((a, b) => {
      if (sort === 'pid') return a.pid - b.pid;
      if (sort === 'mem') return b.mem - a.mem || b.rss - a.rss;
      if (sort === 'rss') return b.rss - a.rss;
      return b.cpu - a.cpu || b.rss - a.rss;
    });
  }, [snapshot, query, sort]);

  const memory = snapshot?.memory;
  const swap = snapshot?.swap;
  const network = snapshot?.network;
  const fetchedAt = snapshot
    ? new Date(snapshot.fetchedAt).toLocaleTimeString('ko-KR', { hour12: false })
    : '';
  const loadAvg = snapshot?.load || [0, 0, 0];
  const memUsedPct = memory?.percent ?? 0;
  const cachePct = memory
    ? Math.min(
        Math.max(0, 100 - memUsedPct),
        ((memory.cached + memory.buffers) / Math.max(1, memory.total)) * 100,
      )
    : 0;
  const memFreePct = Math.max(0, 100 - memUsedPct - cachePct);

  if (!snapshot && loading) {
    return (
      <div className="machine machine-boot">
        <Loader2 size={20} className="spin" />
        <div>
          <strong>머신 상태를 읽는 중</strong>
          <span>CPU, 메모리, 프로세스 정보를 모으고 있어요.</span>
        </div>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="machine machine-boot machine-boot-error">
        <Server size={20} />
        <div>
          <strong>머신 상태를 불러오지 못했어요</strong>
          <span>{error || '브리지가 실행 중인지 확인해 주세요.'}</span>
        </div>
        <button className="desk-btn ghost small" onClick={() => void load()} disabled={loading}>
          {loading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
          다시 시도
        </button>
      </div>
    );
  }

  return (
    <div className="machine">
      <div className="machine-head">
        <div className="machine-host">
          <span className="machine-host-mark">
            <Server size={17} />
          </span>
          <div>
            <strong>{snapshot.host}</strong>
            <span>
              {snapshot.platform} · {snapshot.arch} · {snapshot.cores.length} cores ·{' '}
              {snapshot.cpuModel}
            </span>
          </div>
        </div>
        <div className="machine-actions">
          <span className={`machine-sync ${paused ? 'paused' : 'live'}`}>
            <i />
            {paused ? '일시정지됨' : `${fetchedAt} 갱신`}
          </span>
          <button
            type="button"
            className={`machine-icon-btn ${paused ? 'live' : ''}`}
            onClick={() => setPaused((value) => !value)}
            aria-label={paused ? '자동 갱신 재개' : '자동 갱신 일시정지'}
            title={paused ? '자동 갱신 재개' : '자동 갱신 일시정지'}
          >
            {paused ? <Play size={14} /> : <Pause size={14} />}
          </button>
          <button
            type="button"
            className="machine-icon-btn"
            onClick={() => void load()}
            disabled={loading}
            aria-label="머신 상태 새로고침"
            title="머신 상태 새로고침"
          >
            <RefreshCw size={14} className={loading ? 'spin' : ''} />
          </button>
        </div>
      </div>

      {error && (
        <div className="machine-banner" role="alert">
          <Activity size={14} />
          <span>{error}</span>
        </div>
      )}

      <div className="machine-stats">
        <article className={`machine-stat ${usageTone(snapshot.cpu)}`}>
          <span className="machine-stat-ico">
            <Cpu size={16} />
          </span>
          <div>
            <small>CPU</small>
            <strong>{formatUsage(snapshot.cpu)}</strong>
            <em>{snapshot.cores.length} logical cores</em>
          </div>
        </article>
        <article className={`machine-stat ${usageTone(memUsedPct)}`}>
          <span className="machine-stat-ico">
            <MemoryStick size={16} />
          </span>
          <div>
            <small>RAM</small>
            <strong>{formatBytes(memory?.used || 0)}</strong>
            <em>
              / {formatBytes(memory?.total || 0)} · {formatUsage(memUsedPct)}
            </em>
          </div>
        </article>
        <article className="machine-stat net">
          <span className="machine-stat-ico">
            <Network size={16} />
          </span>
          <div>
            <small>NET</small>
            <strong>↓ {formatRate(network?.rxPerSec || 0)}</strong>
            <em>
              ↑ {formatRate(network?.txPerSec || 0)} · 연결{' '}
              {network?.connections.established ?? 0}
            </em>
          </div>
        </article>
        <article className={`machine-stat ${usageTone(snapshot.cores.length ? (loadAvg[0] / snapshot.cores.length) * 100 : 0)}`}>
          <span className="machine-stat-ico">
            <Gauge size={16} />
          </span>
          <div>
            <small>LOAD</small>
            <strong>{loadAvg[0].toFixed(2)}</strong>
            <em>
              5m {loadAvg[1].toFixed(2)} · 15m {loadAvg[2].toFixed(2)}
            </em>
          </div>
        </article>
        <article className="machine-stat">
          <span className="machine-stat-ico">
            <Clock3 size={16} />
          </span>
          <div>
            <small>UPTIME</small>
            <strong>{formatUptime(snapshot.uptime)}</strong>
            <em>{snapshot.processCount} processes</em>
          </div>
        </article>
      </div>

      <div className="machine-charts">
        <MachineChart
          tone="cpu"
          icon={<Cpu size={13} />}
          title="CPU 사용률"
          value={formatUsage(snapshot.cpu)}
          hint={`${snapshot.cores.length} cores`}
          data={history.map((point) => point.cpu)}
          max={100}
          unit="%"
        />
        <MachineChart
          tone="mem"
          icon={<MemoryStick size={13} />}
          title="메모리 사용률"
          value={formatUsage(memUsedPct)}
          hint={`${formatBytes(memory?.used || 0)} / ${formatBytes(memory?.total || 0)}`}
          data={history.map((point) => point.mem)}
          max={100}
          unit="%"
        />
        <MachineChart
          tone="load"
          icon={<Gauge size={13} />}
          title="1분 로드"
          value={loadAvg[0].toFixed(2)}
          hint={`${snapshot.cores.length} cores 기준`}
          data={history.map((point) => point.load)}
          max={Math.max(1, snapshot.cores.length)}
          unit=""
        />
        <NetworkChart points={history} />
      </div>

      <section className="machine-card" aria-label="코어별 CPU 사용률">
        <header>
          <h3>
            <Cpu size={14} /> 코어별 사용률
          </h3>
          <span>{snapshot.cpuModel}</span>
        </header>
        <div className="machine-core-grid">
          {snapshot.cores.map((core) => (
            <div className="machine-core" key={core.index}>
              <span>CPU{core.index}</span>
              <div className="machine-bar">
                <i
                  className={usageTone(core.usage)}
                  style={{ width: `${Math.max(1, core.usage)}%` }}
                />
              </div>
              <b>{formatUsage(core.usage)}</b>
            </div>
          ))}
        </div>
      </section>

      <div className="machine-duo">
        <section className="machine-card" aria-label="메모리 사용량">
          <header>
            <h3>
              <MemoryStick size={14} /> 메모리
            </h3>
            <span>
              {formatBytes(memory?.used || 0)} / {formatBytes(memory?.total || 0)}
            </span>
          </header>
          <div
            className="machine-mem-track"
            role="img"
            aria-label={`메모리 사용률 ${formatUsage(memUsedPct)}`}
          >
            <i className="seg-used" style={{ width: `${memUsedPct}%` }} />
            <i className="seg-cache" style={{ width: `${cachePct}%` }} />
            <i className="seg-free" style={{ width: `${memFreePct}%` }} />
          </div>
          <div className="machine-legend">
            <span>
              <i className="dot-used" /> 사용 {formatBytes(memory?.used || 0)}
            </span>
            <span>
              <i className="dot-cache" /> 버퍼·캐시{' '}
              {formatBytes((memory?.cached || 0) + (memory?.buffers || 0))}
            </span>
            <span>
              <i className="dot-free" /> 여유 {formatBytes(memory?.available || 0)}
            </span>
          </div>
        </section>

        <section className="machine-card" aria-label="스왑 사용량">
          <header>
            <h3>
              <Activity size={14} /> 스왑
            </h3>
            <span>
              {swap?.total
                ? `${formatBytes(swap.used)} / ${formatBytes(swap.total)}`
                : '사용 안 함'}
            </span>
          </header>
          <div
            className="machine-mem-track"
            role="img"
            aria-label={`스왑 사용률 ${formatUsage(swap?.percent || 0)}`}
          >
            <i className="seg-used" style={{ width: `${swap?.percent || 0}%` }} />
            <i className="seg-free" style={{ width: `${100 - (swap?.percent || 0)}%` }} />
          </div>
          <div className="machine-legend">
            <span>
              <i className="dot-used" /> 사용 {formatBytes(swap?.used || 0)}
            </span>
            <span>
              <i className="dot-free" /> 여유 {formatBytes(swap?.free || 0)}
            </span>
          </div>
        </section>
      </div>

      <section className="machine-card machine-net" aria-label="네트워크">
        <header>
          <h3>
            <Network size={14} /> 네트워크
          </h3>
          <span>
            {network?.defaultInterface ? `${network.defaultInterface} 경유` : '기본 인터페이스 없음'}
            {network?.gateway ? ` · gw ${network.gateway}` : ''}
            {` · 연결 ${network?.connections.established ?? 0}/${network?.connections.listening ?? 0}`}
          </span>
        </header>
        <div className="machine-ifaces">
          {(network?.interfaces || []).map((iface) => (
            <article className="machine-iface" key={iface.name}>
              <div className="machine-iface-top">
                <i className={`machine-iface-state ${iface.state}`} />
                <strong>{iface.name}</strong>
                {iface.name === network?.defaultInterface && <em className="tag">default</em>}
                {iface.speedMbps ? <span>{iface.speedMbps} Mbps</span> : null}
              </div>
              <code title={iface.addresses.join(', ')}>{iface.address || '주소 없음'}</code>
              <div className="machine-iface-rates">
                <span className="rx">
                  <ArrowDown size={10} /> {formatRate(iface.rxPerSec)}
                </span>
                <span className="tx">
                  <ArrowUp size={10} /> {formatRate(iface.txPerSec)}
                </span>
              </div>
              <div className="machine-iface-total">
                <span>RX {formatBytes(iface.rx)}</span>
                <span>TX {formatBytes(iface.tx)}</span>
                {iface.rxErrors + iface.txErrors > 0 && (
                  <span className="err">ERR {iface.rxErrors + iface.txErrors}</span>
                )}
              </div>
            </article>
          ))}
          {!network?.interfaces?.length && (
            <p className="machine-empty">표시할 네트워크 인터페이스가 없어요.</p>
          )}
        </div>
      </section>

      <section className="machine-card machine-procs" aria-label="프로세스 목록">
        <header>
          <h3>
            <Activity size={14} /> 프로세스
            <span className="machine-count">{snapshot.processCount}</span>
          </h3>
          <label className="machine-search">
            <Search size={13} />
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="프로세스 검색"
              spellCheck={false}
            />
          </label>
          <div className="machine-sort" role="group" aria-label="프로세스 정렬">
            <ArrowUpDown size={12} />
            {SORTS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={sort === item.id ? 'active' : ''}
                onClick={() => setSort(item.id)}
                aria-pressed={sort === item.id}
              >
                {item.label}
              </button>
            ))}
          </div>
        </header>
        <div className="machine-table-wrap">
          <table className="machine-table">
            <thead>
              <tr>
                <th>PID</th>
                <th>CPU%</th>
                <th>MEM%</th>
                <th>RES</th>
                <th>STAT</th>
                <th>TIME</th>
                <th className="machine-cmd">COMMAND</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((proc) => (
                <tr key={proc.pid} className={proc.cpu >= 50 ? 'hot' : ''}>
                  <td>{proc.pid}</td>
                  <td>{proc.cpu.toFixed(1)}</td>
                  <td>{proc.mem.toFixed(1)}</td>
                  <td>{formatBytes(proc.rss)}</td>
                  <td>{proc.stat}</td>
                  <td>{proc.etime}</td>
                  <td className="machine-cmd" title={proc.args}>
                    {proc.args}
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="machine-empty">
                    {query ? '검색과 일치하는 프로세스가 없어요.' : '표시할 프로세스가 없어요.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

type MachineChartProps = {
  tone: 'cpu' | 'mem' | 'load';
  icon: ReactNode;
  title: string;
  value: string;
  hint: string;
  data: number[];
  max: number;
  unit: '%' | '';
};

function NetworkChart({ points }: { points: HistoryPoint[] }) {
  const width = 960;
  const height = 118;
  const padding = 8;
  const series =
    points.length > 1
      ? points
      : [
          { at: '', cpu: 0, mem: 0, load: 0, rx: 0, tx: 0 },
          { at: '', cpu: 0, mem: 0, load: 0, rx: 0, tx: 0 },
        ];
  const peak = Math.max(...series.map((point) => Math.max(point.rx, point.tx)));
  const max = niceMax(Math.max(1024, peak));
  const step = width / Math.max(1, series.length - 1);
  const y = (raw: number) =>
    height - padding - (Math.min(max, Math.max(0, raw)) / max) * (height - padding * 2);
  const line = (key: 'rx' | 'tx') =>
    series.map((point, index) => `${(index * step).toFixed(1)},${y(point[key]).toFixed(1)}`);
  const rxPoints = line('rx');
  const txPoints = line('tx');
  const rxArea = `M${rxPoints.join(' L')} L${width},${height} L0,${height} Z`;
  const last = series[series.length - 1];
  const avgRx = series.reduce((sum, point) => sum + point.rx, 0) / series.length;
  const avgTx = series.reduce((sum, point) => sum + point.tx, 0) / series.length;

  return (
    <article className="machine-chart net" aria-label="네트워크 처리량">
      <header>
        <h3>
          <Network size={13} /> 네트워크 처리량
        </h3>
        <strong>
          ↓ {formatRate(last.rx)} <span>↑ {formatRate(last.tx)}</span>
        </strong>
      </header>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label="네트워크 수신량과 송신량 그래프"
      >
        <defs>
          <linearGradient id="machine-chart-net" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" className="stop-top" />
            <stop offset="100%" className="stop-bottom" />
          </linearGradient>
        </defs>
        <g className="chart-grid">
          <line x1="0" y1="24" x2={width} y2="24" />
          <line x1="0" y1={height / 2} x2={width} y2={height / 2} />
          <line x1="0" y1={height - 24} x2={width} y2={height - 24} />
        </g>
        <path d={rxArea} fill="url(#machine-chart-net)" className="chart-fill" />
        <path d={`M${rxPoints.join(' L')}`} className="net-line rx" />
        <path d={`M${txPoints.join(' L')}`} className="net-line tx" />
        <circle cx={width} cy={y(last.rx)} r="2.5" className="net-dot rx" />
        <circle cx={width} cy={y(last.tx)} r="2.5" className="net-dot tx" />
      </svg>
      <footer>
        <span className="net-legend">
          <i className="rx" /> 평균 수신 {formatRate(avgRx)}
          <i className="tx" /> 평균 송신 {formatRate(avgTx)}
        </span>
        <span>peak {formatRate(peak)} · 3분</span>
      </footer>
    </article>
  );
}

function MachineChart({ tone, icon, title, value, hint, data, max, unit }: MachineChartProps) {
  const width = 320;
  const height = 92;
  const padding = 8;
  const series = data.length === 0 ? [0] : data.length === 1 ? [data[0], data[0]] : data;
  const step = width / Math.max(1, series.length - 1);
  const y = (raw: number) => {
    const clamped = Math.min(max, Math.max(0, raw));
    return height - padding - (clamped / max) * (height - padding * 2);
  };
  const points = series.map(
    (raw, index) => `${(index * step).toFixed(1)},${y(raw).toFixed(1)}`,
  );
  const line = `M${points.join(' L')}`;
  const area = `${line} L${width},${height} L0,${height} Z`;
  const values = data.length ? data : [0];
  const average = values.reduce((sum, item) => sum + item, 0) / values.length;
  const peak = Math.max(...values);
  const gradientId = `machine-chart-${tone}`;
  const lastY = y(values[values.length - 1] ?? 0);
  const format = (raw: number) =>
    unit === '%' ? `${raw >= 10 ? raw.toFixed(0) : raw.toFixed(1)}%` : raw.toFixed(2);

  return (
    <article className={`machine-chart ${tone}`} aria-label={title}>
      <header>
        <h3>
          {icon}
          {title}
        </h3>
        <strong>{value}</strong>
      </header>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`${title} 그래프`}
      >
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" className="stop-top" />
            <stop offset="100%" className="stop-bottom" />
          </linearGradient>
        </defs>
        <g className="chart-grid">
          <line x1="0" y1="24" x2={width} y2="24" />
          <line x1="0" y1={height / 2} x2={width} y2={height / 2} />
          <line x1="0" y1={height - 24} x2={width} y2={height - 24} />
        </g>
        <path d={area} fill={`url(#${gradientId})`} className="chart-fill" />
        <path d={line} className="chart-line" />
        <circle cx={width} cy={lastY} r="2.5" className="chart-dot" />
      </svg>
      <footer>
        <span title={hint}>{hint}</span>
        <span>
          avg {format(average)} · peak {format(peak)}
        </span>
      </footer>
    </article>
  );
}
