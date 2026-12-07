export interface WorkingMemoryVersions {
  current(channelSessionId: string): number
  advance(channelSessionId: string): number
}

export function createWorkingMemoryVersions(): WorkingMemoryVersions {
  const versions = new Map<string, number>()
  return {
    current(channelSessionId) { return versions.get(channelSessionId) ?? 0 },
    advance(channelSessionId) {
      const version = (versions.get(channelSessionId) ?? 0) + 1
      versions.set(channelSessionId, version)
      return version
    },
  }
}
