'use strict';
// The threads of codecache.js. One checks a whole mods folder, sends back what it found and ends; its helpers each read one
// jar after another until they are stopped. A failure ends the thread with an error, which codecache.js handles.
const { parentPort, workerData } = require('worker_threads');
const { scan, helperJob } = require('./codecache');

if (workerData.helper) parentPort.on('message', (job) => parentPort.postMessage(helperJob(job)));
else scan(workerData).then((r) => parentPort.postMessage(r));
