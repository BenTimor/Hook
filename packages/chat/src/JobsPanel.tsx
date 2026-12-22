import { useEffect, useMemo, useState } from "react";
import { ChevronDown, Loader2, Square } from "lucide-react";

import type { JobView } from "./types";
import "./chat.css";

function compactDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const rest = seconds % 60;
    return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
  }
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A visible clock only while something is moving; an idle panel costs nothing. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  return now;
}

function JobRow({
  job,
  now,
  onStop,
}: {
  job: JobView;
  now: number;
  onStop: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const meta = ["Running", compactDuration(now - job.startedAt), job.machine]
    .filter(Boolean)
    .join(" · ");

  return (
    <section className="job-card" data-status="running">
      <header className="job-card-head">
        <button
          className="job-card-toggle"
          aria-expanded={open}
          title={open ? "Hide the script" : "Show the script"}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="job-card-icon" aria-hidden="true">
            <Loader2 className="job-spin" strokeWidth={2.2} />
          </span>
          <span className="job-card-heading">
            <span className="job-card-title">{job.title || job.id}</span>
            <span className="job-card-meta">{meta}</span>
          </span>
          <ChevronDown className="job-card-chevron" strokeWidth={2} />
        </button>
        <button
          className="job-card-stop"
          title="Stop this background job"
          aria-label={`Stop ${job.title || job.id}`}
          onClick={() => onStop(job.id)}
        >
          <Square strokeWidth={2.6} fill="currentColor" />
          Stop
        </button>
      </header>
      {open && (
        <div className="job-card-body">
          {job.code ? (
            <div className="job-card-section">
              <div className="job-card-label">Script</div>
              <pre className="job-card-code">{job.code}</pre>
            </div>
          ) : (
            <div className="job-card-empty">
              Still running — its output arrives when it finishes.
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export interface JobsPanelProps {
  /** Every job of the conversation, oldest first, as the backend sent them. */
  jobs: JobView[];
  /** Stop one running job. */
  onStop: (id: string) => void;
  /** Stop every running job. */
  onStopAll: () => void;
}

/**
 * The background jobs of the conversation, above the composer: what is still
 * running, each with its clock, its script in an inspector and the button that
 * stops it. Only running jobs are drawn — a job leaves the panel the moment it
 * settles (its result is already a note in the conversation), and with nothing
 * running the panel and its heading are gone entirely. The whole list comes
 * from the backend's `jobs` event, so the panel never guesses at a script's
 * state.
 */
export function JobsPanel({ jobs, onStop, onStopAll }: JobsPanelProps) {
  const running = useMemo(
    () => jobs.filter((job) => job.status === "running"),
    [jobs],
  );
  const now = useNow(running.length > 0);
  if (running.length === 0) return null;

  return (
    <div className="jobs-board" role="region" aria-label="Background jobs">
      <div className="jobs-head">
        <span className="jobs-head-title">
          <span className="jobs-head-icon" data-running="true">
            <Loader2 strokeWidth={2.2} aria-hidden="true" />
          </span>
          Background jobs
          <span className="jobs-head-count">{running.length}</span>
        </span>
        <button
          className="jobs-stop-all"
          title="Stop every running background job"
          onClick={onStopAll}
        >
          <Square strokeWidth={2.6} fill="currentColor" />
          Stop all
        </button>
      </div>
      <div className="jobs-list">
        {running.map((job) => (
          <JobRow key={job.id} job={job} now={now} onStop={onStop} />
        ))}
      </div>
    </div>
  );
}
