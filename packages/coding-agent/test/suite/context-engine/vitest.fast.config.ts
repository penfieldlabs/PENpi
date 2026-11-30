import config from "./vitest.config.ts";

// The fast loop's engine tests (npm run test:penpi): excludes the slow multi-seed honest sweeps
// (npm test and CI still run every file via vitest.config.ts). Non-mocking test files share a
// worker module graph (`isolate: false`) while tests using file-level `vi.mock` run isolated.
const SLOW = ["d24-honest-switch.test.ts", "v090-honest-detection.test.ts", "honest-provider.test.ts"];
const ISOLATED = ["engine-log.test.ts", "v090-cached-input.test.ts"];

const baseExclude = [...(config.test?.exclude ?? []), ...SLOW.map((f) => `test/suite/context-engine/${f}`)];
const { include: _include, exclude: _exclude, ...sharedTest } = config.test ?? {};

export default {
	...config,
	test: {
		...sharedTest,
		projects: [
			{
				extends: true,
				test: {
					name: "ce-shared",
					include: ["test/suite/context-engine/**/*.test.ts"],
					exclude: [...baseExclude, ...ISOLATED.map((f) => `test/suite/context-engine/${f}`)],
					isolate: false,
				},
			},
			{
				extends: true,
				test: {
					name: "ce-isolated",
					include: ISOLATED.map((f) => `test/suite/context-engine/${f}`),
					isolate: true,
				},
			},
		],
	},
};
