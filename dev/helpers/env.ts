/**
 * @description Loads a .env file (without overriding existing variables), if there is one,
 * and returns the resulting environment.
 */
export const loadDevEnv = (file: string): NodeJS.ProcessEnv => {
	try {
		process.loadEnvFile(file)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw error
		}
	}
	return process.env
}
