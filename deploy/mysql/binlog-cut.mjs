// Where a binary log stops being wanted (S-273): reads one binary log file of MySQL 8.4 and prints the position of the first transaction that
// was committed at or after a moment (never a place inside a transaction), so that mysql/pitr.sh can tell MySQL's replication applier to stop there. MySQL cannot stop at a time by
// itself, and mysqlbinlog is in neither image used here. Nothing but Node is needed, so it runs in the app image:
//   node binlog-cut.mjs <until: ISO time with zone, or "latest"> < binlog.000007
// Output, one line: "cut <position> <last wanted commit> <written>" or "end <size> <last commit> <written>". <written> is the time of the last
// event read, which says how far the file reaches. "-" when there is none.
// A file that is cut short or is not a binary log is an error: replaying part of one would silently lose changes.

/* global process, console, Buffer */
const MAGIC = 0xfe, BIN = "bin";
const GTID = 33, ANONYMOUS_GTID = 34, TAGGED_GTID = 42, HEADER = 19;
// in the body of a (not tagged) GTID event: flags 1, source id 16, number 8, type code 1, last committed 8, sequence number 8, then this
const COMMIT_TIME_AT = 42;

// of an event only the header and, for a GTID, the start of the body are looked at
const WANTED = HEADER + COMMIT_TIME_AT + 7;

/** Takes a log in pieces (a log can be 1 GB and this runs in a container with far less memory): push() each piece, then end().
 * @param {number} untilMs  the first moment NOT wanted, in ms since 1970 (Infinity: everything) */
export function createCutter(untilMs) {
  let held = Buffer.alloc(0), at = 0, skip = 0, started = false, result = null, last = null, written = null;
  const push = (chunk) => {
    if (result) return;
    if (skip >= chunk.length) { skip -= chunk.length; return; }
    held = held.length ? Buffer.concat([held, chunk.subarray(skip)]) : chunk.subarray(skip);
    skip = 0;
    if (!started) {
      if (held.length < 4) return;
      if (held[0] !== MAGIC || held.toString("latin1", 1, 4) !== BIN) throw new Error("not a MySQL binary log");
      held = held.subarray(4);
      at = 4;
      started = true;
    }
    while (held.length >= HEADER) {
      const type = held[4], size = held.readUInt32LE(9);
      if (size < HEADER) throw new Error(`the binary log is cut short at position ${at}`);
      if (type === TAGGED_GTID) throw new Error("tagged GTIDs are not supported: the commit time cannot be read");
      if (held.length < Math.min(size, WANTED)) return;
      const stamp = held.readUInt32LE(0) * 1000;
      if (type === GTID || type === ANONYMOUS_GTID) {
        // microseconds, 7 bytes; the top bit only says that a second time follows
        const t = HEADER + COMMIT_TIME_AT;
        const micros = size >= WANTED ? held.readUIntLE(t, 6) + (held[t + 6] & 0x7f) * 2 ** 48 : 0;
        const committed = micros ? micros / 1000 : stamp;
        if (committed >= untilMs) { result = { cut: true, position: at, last, written: committed }; return; }
        last = committed;
      }
      if (size > held.length) {
        // the rest of this event is in later pieces
        skip = size - held.length;
        at += size;
        held = Buffer.alloc(0);
        if (stamp) written = Math.max(written ?? 0, stamp);
        return;
      }
      if (stamp) written = Math.max(written ?? 0, stamp);
      at += size;
      held = held.subarray(size);
    }
  };
  const end = () => {
    if (result) return result;
    if (!started) throw new Error("not a MySQL binary log");
    if (held.length || skip) throw new Error(`the binary log is cut short at position ${skip ? at : at + held.length}`);
    return { cut: false, position: at, last, written };
  };
  return { push, end };
}

/** @param {Buffer} log  a whole log @param {number} untilMs */
export function cutBinlog(log, untilMs) {
  const cutter = createCutter(untilMs);
  cutter.push(log);
  return cutter.end();
}

export function parseUntil(text) {
  if (text === "latest") return Infinity;
  const t = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:?\d\d)$/.test(text) ? Date.parse(text.replace(" ", "T")) : NaN;
  if (Number.isNaN(t)) throw new Error('the moment is "latest" or a time with a zone, e.g. 2026-12-14T10:15:00Z');
  return t;
}

const iso = (ms) => (ms === null ? "-" : new Date(ms).toISOString());
export const report = (r) => `${r.cut ? "cut" : "end"} ${r.position} ${iso(r.last)} ${iso(r.written)}`;

// run as a program: "node binlog-cut.mjs <until>" or, inside a container without the file, "node -e <this text> <until>"
if (process.argv[1]?.endsWith("binlog-cut.mjs") || process.env.PP_BINLOG_CUT === "1") {
  const until = process.argv[process.argv.length - 1];
  const fail = (e) => { console.error(`binlog-cut: ${e.message}`); process.exitCode = 1; };
  try {
    const cutter = createCutter(parseUntil(until));
    let broken = false;
    process.stdin.on("data", (c) => { if (!broken) try { cutter.push(c); } catch (e) { broken = true; fail(e); } });
    process.stdin.on("end", () => { if (!broken) try { console.log(report(cutter.end())); } catch (e) { fail(e); } });
  } catch (e) {
    fail(e);
    process.stdin.resume();
  }
}
