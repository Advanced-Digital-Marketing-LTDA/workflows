/** Ends a program, and what it started, once its time is up. */
export const TIMEOUT = "/usr/bin/timeout";

/** 124 is a stop at the limit, and 137 one that needed force. */
export const wasStopped = ({ status }) => status === 124 || status === 137;
