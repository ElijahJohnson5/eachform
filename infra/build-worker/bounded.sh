#!/usr/bin/sh
# /opt/adaptive/bin/bounded SECONDS PROGRAM [ARG...]: the entrypoint of every build step.
#
# Bounds the step from inside its container, so it ends even when the worker that started it is
# gone (SIGKILL, OOM kill, crash; security review P3X-2). GNU `timeout` becomes the container's
# PID 1 and SIGKILLs the step's process group after SECONDS; when PID 1 exits, the kernel kills
# every other process in the container's PID namespace and Docker stops the container. Processes
# in the container cannot signal PID 1 (it has no handlers). The worker also sets RLIMIT_CPU
# (`--ulimit cpu`) and normally kills the container itself before SECONDS.
#
# The compile step freezes the clock with libfaketime. `timeout` must keep the real clock, so the
# worker passes the library as ADAPTIVE_STEP_PRELOAD and it becomes LD_PRELOAD for the step only.
# The shell's own PWD is not passed on: the step sees only the image's environment and the worker's.
set -eu
seconds=$1
shift
exec /opt/adaptive/bin/timeout --signal=KILL "$seconds" /usr/bin/sh -c '
if [ -n "${ADAPTIVE_STEP_PRELOAD:-}" ]; then
  LD_PRELOAD=$ADAPTIVE_STEP_PRELOAD
  export LD_PRELOAD
fi
unset ADAPTIVE_STEP_PRELOAD PWD OLDPWD
exec "$@"' bounded "$@"
