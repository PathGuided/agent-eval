// Grades one run in a thread of its own, because a grader blocks the thread that calls it.
import { workerData } from 'node:worker_threads';
import { gradeOne } from './run-suite.mjs';

gradeOne(workerData);
