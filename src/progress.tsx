import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, PointerEvent } from "react";
import type { Goal, Task } from "./api.ts";
import { Tabs } from "./components.tsx";
import { Icon } from "./icons.tsx";
import { burnup, bySource, niceScale, PERIODS, projection, SOURCES, standing } from "./lib/burnup.ts";
import type { Interval, Period, Point, Projection, Source } from "./lib/burnup.ts";
import { axisLabel, daysFrom, easeOut, LABEL_GAP, mix, mixAll, nearest, pickLabels, sampleLines, SAMPLES } from "./lib/chart.ts";
import { toISODate } from "./lib/dates.ts";
import { dayHeading } from "./lib/summary.ts";

/**
 * How the work is going: a burnup chart of every task, or of one goal's, with how many there
 * are and how many are completed at the end of each day, week or month. With the projection
 * on, it also says where the pace of the last 14 days leads.
 */
export function ProgressView(props: {
  /** The app's tasks. Here only a sign that something changed: the chart needs every completed task, however old. */
  tasks: Task[];
  goal?: Goal;
  today: string;
  load: (doneDays: null) => Promise<Task[]>;
  onError: (message: string) => void;
  onBack: () => void;
}) {
  const { tasks, goal, today, load, onError } = props;
  const [all, setAll] = useState<Task[] | null>(null);
  const [period, setPeriod] = useState<Period>("30d");
  const [source, setSource] = useState<Source>("all");
  const [projecting, setProjecting] = useState(false);
  const switchId = useId();

  // Again whenever the app's tasks change, by the user's hand or an agent's. What was shown stays until the new ones are in.
  useEffect(() => {
    let current = true;
    load(null).then(
      (found) => current && setAll(found),
      (e) => current && onError(String(e)),
    );
    return () => {
      current = false;
    };
  }, [tasks, load, onError]);

  // A control works on what is loaded; switching one never asks the database again.
  const goalId = goal?.id;
  const goalCreated = goal && toISODate(new Date(goal.created_at));
  const scoped = useMemo(
    () => all && bySource(goalId === undefined ? all : all.filter((t) => t.goal_id === goalId), source),
    [all, goalId, source],
  );
  const chart = useMemo(() => scoped && burnup(scoped, today, period, goalCreated), [scoped, today, period, goalCreated]);
  const ahead = useMemo(
    () => (scoped && chart && chart.points.length > 0 ? projection(scoped, today, chart.points[0].day) : null),
    [scoped, chart, today],
  );
  const now = chart?.points[chart.points.length - 1];

  return (
    <>
      {goal && (
        <div className="toolbar identity">
          <button className="link back" tabIndex={0} title="Back to its board (Esc)" onClick={props.onBack}>
            <Icon name="arrowLeft" size={14} />
            <span>{goal.title}</span>
          </button>
        </div>
      )}
      <div className="toolbar controls">
        <Tabs label="Period" options={PERIODS} value={period} onChange={setPeriod} />
        <div className="controls-end">
          <Tabs label="Tasks" quiet options={SOURCES} value={source} onChange={setSource} />
          {/* A label, so a click on the word turns the switch too. */}
          <label className="switch">
            <span id={switchId}>Projection</span>
            <button
              type="button"
              className="toggle"
              role="switch"
              aria-checked={projecting}
              aria-labelledby={switchId}
              tabIndex={0}
              onClick={() => setProjecting(!projecting)}
            />
          </label>
        </div>
      </div>
      {/* Nothing under the controls until the tasks are in, so an empty chart never flashes by. */}
      {chart && !now && <p className="empty chart-empty">No tasks yet</p>}
      {chart && now && (
        <>
          <Standing now={now} ahead={projecting ? ahead : null} today={today} />
          <BurnupChart points={chart.points} interval={chart.interval} today={today} ahead={projecting ? ahead : null} />
          <Legend dashed={projecting && ahead?.kind === "estimate"} />
        </>
      )}
    </>
  );
}

/** Today's numbers in one line, and where the projection leads when it is on. */
function Standing({ now, ahead, today }: { now: Point; ahead: Projection | null; today: string }) {
  const { remaining, percent } = standing(now);
  const where =
    ahead === null ? null
    : ahead.kind === "done" ? "Everything is completed"
    : ahead.kind === "none" ? "No estimate: nothing was completed in the last 14 days"
    : `At this pace: done by ${dayHeading(ahead.day, today)}`;
  return (
    <p className="standing" role="status">
      <strong>{now.completed}</strong> of {now.scope} done · {remaining} remaining · {percent}%{where && ` · ${where}`}
    </p>
  );
}

/** `dashed`: the projection is drawn, so it is named too. */
function Legend({ dashed }: { dashed: boolean }) {
  return (
    <ul className="legend">
      <li>
        <svg width="16" height="10" aria-hidden="true">
          <path className="line-scope" d="M1 8.5H8V2.5H15" />
        </svg>
        Scope
      </li>
      <li>
        <svg width="16" height="10" aria-hidden="true">
          <path className="line-completed" d="M2 8L14 2" />
        </svg>
        Completed
      </li>
      {dashed && (
        <li>
          <svg width="16" height="10" aria-hidden="true">
            <path className="line-projection" d="M1 5H15" />
          </svg>
          Projection
        </li>
      )}
    </ul>
  );
}

/** Room around the plot: the counts on the left, the dates below. */
const MARGIN = { left: 36, right: 16, top: 12, bottom: 26 };
/** How long the lines take to move to a new shape, and things that come and go to fade. */
const MOVE_MS = 450;
const FADE_MS = 200;
/** Between the reading's line and its tooltip. */
const TIP_GAP = 12;
/** About how wide a date under the axis is, in 11px text; on the generous side, so two never touch. */
const textWidth = (text: string) => text.length * 6.5;

/** What the chart is drawn to. Positions along the axis are fractions of the plot's width. */
interface Shape {
  points: Point[];
  interval: Interval;
  /** Each point's position. */
  at: number[];
  /** Today's position: the end of the axis, unless a projection carries it on. */
  todayAt: number;
  ymax: number;
  ticks: number[];
  /** Where the dashed line meets the axis's end: its count, and that day. */
  projection: { end: number; day: string } | null;
}

/** What moves between two shapes: the lines as samples, the scale, today's position and the dashed line's end. */
interface Frame {
  scope: number[];
  completed: number[];
  ymax: number;
  todayAt: number;
  projectionEnd: number;
}

function shapeOf(points: Point[], interval: Interval, ahead: Projection | null): Shape {
  const first = points[0].day;
  const estimate = ahead?.kind === "estimate" ? ahead : null;
  const span = daysFrom(first, estimate ? estimate.axisEnd : points[points.length - 1].day);
  // A single point, with nothing to project, has no length: it sits at the left.
  const at = points.map((p) => (span === 0 ? 0 : daysFrom(first, p.day) / span));
  const { max, ticks } = niceScale(Math.max(...points.map((p) => p.scope)));
  return {
    points,
    interval,
    at,
    todayAt: at[at.length - 1],
    ymax: max,
    ticks,
    projection: estimate && { end: estimate.endValue, day: estimate.axisEnd },
  };
}

function frameOf(shape: Shape): Frame {
  return {
    ...sampleLines(shape.points),
    ymax: shape.ymax,
    todayAt: shape.todayAt,
    // With no projection the dashed line would lie flat, so turning it on raises it from there.
    projectionEnd: shape.projection?.end ?? shape.points[shape.points.length - 1].completed,
  };
}

const between = (a: Frame, b: Frame, t: number): Frame => ({
  scope: mixAll(a.scope, b.scope, t),
  completed: mixAll(a.completed, b.completed, t),
  ymax: mix(a.ymax, b.ymax, t),
  todayAt: mix(a.todayAt, b.todayAt, t),
  projectionEnd: mix(a.projectionEnd, b.projectionEnd, t),
});

/** The dates under the axis, with the axis's own end when a projection carries it past today. */
function labelsOf(shape: Shape, today: string, width: number): { key: string; at: number; text: string }[] {
  const texts = shape.points.map((p) => axisLabel(p.day, shape.interval, today));
  const endText = shape.projection && axisLabel(shape.projection.day, "day", today);
  const wide = Math.max(...[...texts, endText ?? ""].map(textWidth));
  const xs = shape.at.map((at) => at * width);
  const picked = pickLabels(xs, wide, 6, endText === null ? undefined : width);
  const labels = picked.map((i) => ({ key: `${texts[i]}@${shape.at[i].toFixed(4)}`, at: shape.at[i], text: texts[i] }));
  if (endText !== null && width - xs[0] >= wide + LABEL_GAP) labels.push({ key: `${endText}@end`, at: 1, text: endText });
  return labels;
}

const REDUCE = "(prefers-reduced-motion: reduce)";

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => matchMedia(REDUCE).matches);
  useEffect(() => {
    const query = matchMedia(REDUCE);
    const change = () => setReduced(query.matches);
    query.addEventListener("change", change);
    return () => query.removeEventListener("change", change);
  }, []);
  return reduced;
}

/** One decimal is finer than a pixel, and keeps the paths short. */
const px = (n: number) => Math.round(n * 10) / 10;

/**
 * The chart, drawn in real pixels so text and hairlines stay sharp. The lines draw in from the
 * left when it first shows (see .draw in styles.css); after that, any change moves them to their
 * new shape rather than drawing them again.
 */
function BurnupChart({ points, interval, today, ahead }: { points: Point[]; interval: Interval; today: string; ahead: Projection | null }) {
  // A new shape only when what it shows has changed: a reload that changed nothing here moves nothing.
  const estimate = ahead?.kind === "estimate" ? ahead : null;
  const signature = JSON.stringify([points, interval, estimate]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shape = useMemo(() => shapeOf(points, interval, estimate), [signature]);
  const rest = useMemo(() => frameOf(shape), [shape]);
  const reduced = useReducedMotion();
  const [motion, setMotion] = useState<{ from: Shape; frame: Frame; fade: number } | null>(null);
  // What is on screen, so a move can start from there, even halfway through another.
  const drawnShape = useRef(shape);
  const drawnFrame = useRef(rest);

  // Before paint, so the new shape never shows for a frame before the move to it starts.
  useLayoutEffect(() => {
    const from = drawnShape.current;
    const start = drawnFrame.current;
    drawnShape.current = shape;
    if (from === shape || reduced) {
      drawnFrame.current = rest;
      setMotion(null);
      return;
    }
    const began = performance.now();
    let request = 0;
    const step = (time: number) => {
      const elapsed = Math.max(0, time - began);
      if (elapsed >= MOVE_MS) {
        drawnFrame.current = rest;
        setMotion(null); // the exact paths again: the scope's steps are square once more
        return;
      }
      const frame = between(start, rest, easeOut(elapsed / MOVE_MS));
      drawnFrame.current = frame;
      setMotion({ from, frame, fade: Math.min(1, elapsed / FADE_MS) });
      request = requestAnimationFrame(step);
    };
    setMotion({ from, frame: start, fade: 0 });
    request = requestAnimationFrame(step);
    return () => cancelAnimationFrame(request);
  }, [shape, rest, reduced]);

  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const element = box.current!;
    const measure = () => {
      const width = element.clientWidth;
      const height = element.clientHeight;
      setSize((was) => (was.width === width && was.height === height ? was : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The day being read. It stays on its day when the period changes, or moves to the nearest point before it.
  const [active, setActive] = useState<string | null>(null);
  const [focused, setFocused] = useState(false);
  const last = shape.points.length - 1;
  let index = -1;
  if (active !== null) {
    index = 0;
    for (let i = 0; i <= last; i++) if (shape.points[i].day <= active) index = i;
  }

  const frame = motion?.frame ?? rest;
  const fade = motion?.fade ?? 1;
  const { left, right, top, bottom } = MARGIN;
  const width = Math.max(0, size.width - left - right);
  const height = Math.max(0, size.height - top - bottom);
  const base = top + height;
  const x = (at: number) => left + at * width;
  const y = (count: number) => base - (count / frame.ymax) * height;
  // A point as the line is drawn now; it differs from the shape's place only while the axis is moving.
  const pointX = (i: number) => x(shape.todayAt === 0 ? 0 : (shape.at[i] / shape.todayAt) * frame.todayAt);

  let scopeLine = "";
  let completedLine = "";
  if (motion) {
    for (let j = 0; j < SAMPLES; j++) {
      const sx = px(x((j / (SAMPLES - 1)) * frame.todayAt));
      scopeLine += `${j === 0 ? "M" : "L"}${sx},${px(y(frame.scope[j]))}`;
      completedLine += `${j === 0 ? "M" : "L"}${sx},${px(y(frame.completed[j]))}`;
    }
  } else {
    shape.points.forEach((p, i) => {
      const sx = px(pointX(i));
      // The scope holds until the next point and rises there: a step after each point.
      scopeLine += i === 0 ? `M${sx},${px(y(p.scope))}` : `H${sx}V${px(y(p.scope))}`;
      completedLine += `${i === 0 ? "M" : "L"}${sx},${px(y(p.completed))}`;
    });
  }
  const area = `${completedLine}V${base}H${px(x(0))}Z`;
  // A line with no length (a single point) is shown as a dot.
  const lone = frame.todayAt * width < 1;

  // Ticks and dates that a change brings fade in, those it takes away fade out.
  const opacity = (now: boolean, before: boolean) => (!motion || (now && before) ? 1 : now ? fade : 1 - fade);
  const ticks = motion ? [...new Set([...motion.from.ticks, ...shape.ticks])] : shape.ticks;
  const labels = useMemo(() => labelsOf(shape, today, width), [shape, today, width]);
  const labelsBefore = useMemo(() => (motion ? labelsOf(motion.from, today, width) : []), [motion?.from, today, width]);
  const dates = [
    ...labels.map((l) => ({ ...l, opacity: opacity(true, labelsBefore.some((b) => b.key === l.key)) })),
    ...labelsBefore.filter((b) => !labels.some((l) => l.key === b.key)).map((b) => ({ ...b, opacity: opacity(false, true) })),
  ];
  const projectionOpacity = shape.projection || motion?.from.projection ? opacity(shape.projection !== null, motion?.from.projection != null) : 0;
  const todayX = x(frame.todayAt);

  const point = index >= 0 ? shape.points[index] : null;
  const reading = point && { ...standing(point), x: pointX(index) };
  const said =
    point && reading && `${dayHeading(point.day, today)}: scope ${point.scope}, completed ${point.completed}, remaining ${reading.remaining}, ${reading.percent}% completed`;

  // The tooltip sits right of the line, and on its left when it would run out of the chart.
  const tip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = tip.current;
    if (!element || !reading) return;
    const w = element.offsetWidth;
    const after = reading.x + TIP_GAP;
    element.style.left = `${after + w <= size.width ? after : Math.max(0, reading.x - TIP_GAP - w)}px`;
  });

  const fill = `burnup-fill-${useId().replace(/[^\w-]/g, "")}`;

  function read(e: PointerEvent<HTMLDivElement>) {
    const at = e.clientX - e.currentTarget.getBoundingClientRect().left;
    setActive(shape.points[nearest(shape.points.map((_, i) => pointX(i)), at)].day);
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const from = index < 0 ? last : index;
    const to =
      e.key === "ArrowLeft" ? (index < 0 ? last : Math.max(from - 1, 0))
      : e.key === "ArrowRight" ? Math.min(from + 1, last)
      : e.key === "Home" ? 0
      : e.key === "End" ? last
      : -1;
    if (to < 0) return;
    e.preventDefault();
    e.stopPropagation(); // the app's keys would otherwise take the arrows to move between columns
    setActive(shape.points[to].day);
  }

  const first = dayHeading(shape.points[0].day, today);
  const label =
    last === 0
      ? `Burnup chart of tasks in scope and completed, ${first}.`
      : `Burnup chart of tasks in scope and completed, ${first} to ${dayHeading(shape.points[last].day, today)}. The arrow keys read one ${interval} at a time.`;

  return (
    <div
      ref={box}
      className="burnup"
      role="group"
      aria-label={label}
      tabIndex={0}
      onPointerMove={read}
      // A reading the keyboard asked for stays when the pointer goes.
      onPointerLeave={(e) => {
        if (!e.currentTarget.matches(":focus-visible")) setActive(null);
      }}
      onFocus={() => {
        setFocused(true);
        setActive((day) => day ?? shape.points[last].day);
      }}
      onBlur={() => {
        setFocused(false);
        setActive(null);
      }}
      onKeyDown={onKeyDown}
    >
      <svg width={size.width} height={size.height} aria-hidden="true">
        {width > 0 && height > 0 && (
          <>
            <defs>
              <linearGradient id={fill} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0" className="fill-top" />
                <stop offset="1" className="fill-bottom" />
              </linearGradient>
            </defs>
            {ticks.map((value) => {
              const ty = Math.round(y(value)) + 0.5;
              const o = opacity(shape.ticks.includes(value), motion?.from.ticks.includes(value) ?? false);
              return (
                <g key={value} opacity={o === 1 ? undefined : o}>
                  <line className={value === 0 ? "grid baseline" : "grid"} x1={left} x2={left + width} y1={ty} y2={ty} />
                  <text x={left - 8} y={ty} dy="0.32em" textAnchor="end">
                    {value}
                  </text>
                </g>
              );
            })}
            {dates.map((d) => {
              const half = textWidth(d.text) / 2;
              return (
                <text
                  key={d.key}
                  x={Math.min(Math.max(x(d.at), half), size.width - half)}
                  y={base + 17}
                  textAnchor="middle"
                  opacity={d.opacity === 1 ? undefined : d.opacity}
                >
                  {d.text}
                </text>
              );
            })}
            <path className="area" fill={`url(#${fill})`} d={area} />
            {projectionOpacity > 0 && frame.todayAt < 0.999 && (
              <g opacity={projectionOpacity === 1 ? undefined : projectionOpacity}>
                <line className="today" x1={Math.round(todayX) + 0.5} x2={Math.round(todayX) + 0.5} y1={top} y2={base} />
                <text className="today-label" x={Math.max(todayX, left + 16)} y={top - 3} textAnchor="middle">
                  Today
                </text>
                <path
                  className="line-projection"
                  d={`M${px(todayX)},${px(y(frame.completed[SAMPLES - 1]))}L${px(x(1))},${px(y(frame.projectionEnd))}`}
                />
              </g>
            )}
            <path className="line-scope draw" pathLength={1} d={scopeLine} />
            <path className="line-completed draw" pathLength={1} d={completedLine} />
            {lone && (
              <>
                <circle className="lone scope" cx={x(0)} cy={y(frame.scope[SAMPLES - 1])} r={3} />
                <circle className="lone completed" cx={x(0)} cy={y(frame.completed[SAMPLES - 1])} r={3} />
              </>
            )}
            {point && reading && (
              <g>
                <line className="cursor" x1={Math.round(reading.x) + 0.5} x2={Math.round(reading.x) + 0.5} y1={top} y2={base} />
                <circle className="dot scope" cx={reading.x} cy={y(point.scope)} r={3.5} />
                <circle className="dot completed" cx={reading.x} cy={y(point.completed)} r={3.5} />
              </g>
            )}
          </>
        )}
      </svg>
      {point && reading && (
        <div className="burnup-tip" ref={tip} aria-hidden="true">
          <p className="tip-day">{dayHeading(point.day, today)}</p>
          <dl>
            <div>
              <dt>Scope</dt>
              <dd>{point.scope}</dd>
            </div>
            <div>
              <dt>Completed</dt>
              <dd>{point.completed}</dd>
            </div>
            <div>
              <dt>Remaining</dt>
              <dd>{reading.remaining}</dd>
            </div>
          </dl>
          <p className="tip-percent">{reading.percent}% completed</p>
        </div>
      )}
      {/* The reading, for a screen reader, as the arrow keys move it. */}
      <p className="visually-hidden" aria-live="polite">
        {focused && said}
      </p>
    </div>
  );
}
