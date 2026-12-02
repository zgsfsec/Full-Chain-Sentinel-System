import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

type ConsoleResourceOptions = Pick<
	ConstructorParameters<typeof DefaultResourceLoader>[0],
	"cwd" | "agentDir" | "extensionFactories" | "appendSystemPrompt"
>;

/** All console roles treat the mounted target directory as data, never as runtime configuration. */
export function createConsoleSessionResources(options: ConsoleResourceOptions): {
	resourceLoader: DefaultResourceLoader;
	settingsManager: SettingsManager;
} {
	const settingsManager = SettingsManager.create(options.cwd, options.agentDir, { projectTrusted: false });
	return {
		settingsManager,
		resourceLoader: new DefaultResourceLoader({ ...options, settingsManager }),
	};
}
