"use strict";

const crypto = require("crypto");

const MAX_KEPT_JOBS = 20;

// Tracks long operations in memory so the browser can follow them without holding a request open.
function createJobService() {
  const jobs = new Map();

  function getCurrent() {
    return [...jobs.values()].find((job) => job.status === "running") || null;
  }

  function get(id) {
    return jobs.get(id) || null;
  }

  function start(type, actor, work, serverId = null) {
    const job = {
      id: crypto.randomUUID(),
      type,
      actor,
      serverId,
      status: "running",
      step: "Memulai",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      result: null,
      error: null,
    };
    jobs.set(job.id, job);
    for (const [id, old] of jobs) {
      if (jobs.size <= MAX_KEPT_JOBS) break;
      if (old.status !== "running") jobs.delete(id);
    }

    const onStep = (step) => {
      job.step = step;
    };
    Promise.resolve()
      .then(() => work(onStep))
      .then(
        (result) => {
          job.status = "done";
          job.result = result;
        },
        (err) => {
          job.status = "failed";
          if (err?.statusCode) {
            job.error = err.message;
          } else {
            job.error = `Gagal pada langkah "${job.step}". Detail ada di log panel.`;
            console.error(`[mc-panel job] ${type} failed:`, err);
          }
        }
      )
      .finally(() => {
        job.finishedAt = new Date().toISOString();
      });
    return job;
  }

  return { start, get, getCurrent };
}

module.exports = { createJobService };
