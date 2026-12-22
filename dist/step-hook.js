require('./sourcemap-register.js');/******/ (() => { // webpackBootstrap
/******/ 	"use strict";
/******/ 	var __webpack_modules__ = ({

/***/ 167:
/***/ ((__unused_webpack_module, exports, __nccwpck_require__) => {


Object.defineProperty(exports, "__esModule", ({ value: true }));
exports.LISTED_FILES_TO_OPEN = exports.WRAP_UP_STEPS = exports.STALE_TIMEOUT_MS = exports.STEP_HOOK_COMMAND = void 0;
exports.wrapUpNoted = wrapUpNoted;
exports.stepCheck = stepCheck;
exports.claimStep = claimStep;
exports.stepHookOutput = stepHookOutput;
exports.runStepHook = runStepHook;
const events_1 = __nccwpck_require__(434);
const fs_1 = __nccwpck_require__(896);
const path_1 = __nccwpck_require__(928);
/** The argument of `dist/index.js` that runs the Claude CLI hook which counts tool steps, instead of a review. */
exports.STEP_HOOK_COMMAND = 'step-hook';
/** How long a CLI may print nothing before its call is stopped as stalled. A tool call prints nothing while it runs, so it must end sooner. */
exports.STALE_TIMEOUT_MS = 90_000;
/** How many tool steps before the end of its budget a model is told to wrap up. */
exports.WRAP_UP_STEPS = 3;
/** How many files a finder must open before it answers, of the uses and again of the reference lines its message lists. */
exports.LISTED_FILES_TO_OPEN = 5;
/** The step of a budget of `steps` whose call carries the wrap-up note. A budget of `WRAP_UP_STEPS` or fewer has none. */
function noteStep(steps) {
    return steps > exports.WRAP_UP_STEPS ? steps - exports.WRAP_UP_STEPS : undefined;
}
/** Whether a call that took `used` tool steps of a budget of `steps` was told to wrap up. */
function wrapUpNoted(used, steps) {
    const step = noteStep(steps);
    return step !== undefined && used >= step;
}
/** Checks the tool call that takes step number `step` of a budget of `steps`. */
function stepCheck(step, steps) {
    if (step > steps)
        return { refusal: `Manki: all ${steps} tool steps are used, so this call did not run. Call no more tools and give your final answer now.` };
    if (step === noteStep(steps))
        return { note: `Manki: only ${exports.WRAP_UP_STEPS} tool steps are left after this one. Finish the check you are on, then give your final answer.` };
    return {};
}
/**
 * Takes the next step number by creating a file named after it in `dir`. Creating a file fails when it exists, so two
 * hooks that run at the same time never get the same number.
 */
function claimStep(dir) {
    for (let step = 1;; step++) {
        try {
            (0, fs_1.closeSync)((0, fs_1.openSync)((0, path_1.join)(dir, String(step)), 'wx'));
            return step;
        }
        catch (error) {
            if (error.code !== 'EEXIST')
                throw error;
        }
    }
}
/** Returns the PreToolUse hook output for a tool call, or an empty string to let it run unchanged. */
function stepHookOutput(check) {
    if (check.refusal)
        return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: check.refusal } });
    if (check.note)
        return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: check.note } });
    return '';
}
/**
 * Runs as the Claude CLI's PreToolUse hook: reads the hook input to its end, takes a step in `dir`, and writes the
 * output that refuses the call or adds the wrap-up note. A hook that fails lets the call run, and the CLI's turn limit
 * still ends the call.
 */
async function runStepHook(dir, steps, input = process.stdin, output = process.stdout) {
    input.resume();
    await (0, events_1.once)(input, 'end');
    const budget = Number(steps);
    if (!dir || !Number.isInteger(budget) || budget <= 0)
        throw new Error(`Manki step hook needs a directory and a step budget, got ${dir} and ${steps}`);
    output.write(stepHookOutput(stepCheck(claimStep(dir), budget)));
}


/***/ }),

/***/ 434:
/***/ ((module) => {

module.exports = require("events");

/***/ }),

/***/ 896:
/***/ ((module) => {

module.exports = require("fs");

/***/ }),

/***/ 928:
/***/ ((module) => {

module.exports = require("path");

/***/ })

/******/ 	});
/************************************************************************/
/******/ 	// The module cache
/******/ 	var __webpack_module_cache__ = {};
/******/ 	
/******/ 	// The require function
/******/ 	function __nccwpck_require__(moduleId) {
/******/ 		// Check if module is in cache
/******/ 		var cachedModule = __webpack_module_cache__[moduleId];
/******/ 		if (cachedModule !== undefined) {
/******/ 			return cachedModule.exports;
/******/ 		}
/******/ 		// Create a new module (and put it into the cache)
/******/ 		var module = __webpack_module_cache__[moduleId] = {
/******/ 			// no module.id needed
/******/ 			// no module.loaded needed
/******/ 			exports: {}
/******/ 		};
/******/ 	
/******/ 		// Execute the module function
/******/ 		var threw = true;
/******/ 		try {
/******/ 			__webpack_modules__[moduleId](module, module.exports, __nccwpck_require__);
/******/ 			threw = false;
/******/ 		} finally {
/******/ 			if(threw) delete __webpack_module_cache__[moduleId];
/******/ 		}
/******/ 	
/******/ 		// Return the exports of the module
/******/ 		return module.exports;
/******/ 	}
/******/ 	
/************************************************************************/
/******/ 	/* webpack/runtime/compat */
/******/ 	
/******/ 	if (typeof __nccwpck_require__ !== 'undefined') __nccwpck_require__.ab = __dirname + "/";
/******/ 	
/************************************************************************/
var __webpack_exports__ = {};
// This entry need to be wrapped in an IIFE because it uses a non-standard name for the exports (exports).
(() => {
var exports = __webpack_exports__;

Object.defineProperty(exports, "__esModule", ({ value: true }));
const tool_steps_1 = __nccwpck_require__(167);
(0, tool_steps_1.runStepHook)(process.argv[2], process.argv[3]);

})();

module.exports = __webpack_exports__;
/******/ })()
;
//# sourceMappingURL=step-hook.js.map