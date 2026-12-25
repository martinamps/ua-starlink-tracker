/**
 * Preloaded before every test file: most tests here pin the checks of
 * united.com and the words the pages use while they run, so that code still
 * works on the day the checks are turned on again. They therefore run with
 * the switch at null, wherever the source has it. The other position is
 * tests/united-checks-stopped.test.ts.
 */

import { setUnitedChecksStop } from "../src/airlines/united-checks";

setUnitedChecksStop(null);
