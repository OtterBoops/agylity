import { useEffect, useState } from 'preact/hooks';
import { checkHealth } from '../../api';
import {
  APP_VERSION,
  fetchLatestMainCommit,
  fetchLatestRelease,
  isNewerVersion,
  mainCommitUrl,
  mainCompareUrl,
} from '../../utils/version';
import {
  DEFAULT_BUILD_CHANNEL,
  formatBuildLabel,
  isNewerMainCommit,
  normalizeBuildCommit,
  resolveBuildChannel,
  type BuildChannel,
} from '../../../../src/shared/build.ts';

interface BuildInfo {
  channel: BuildChannel;
  commit: string | null;
}

interface UpdateInfo {
  hasUpdate: boolean;
  label: string | null;
  title: string | null;
  url: string | null;
}

export interface SidebarVersionInfo {
  buildChannel: BuildChannel;
  buildCommit: string | null;
  versionLabel: string;
  footerVersionLabel: string;
  versionHref: string;
  updateInfo: UpdateInfo;
}

export const useBuildHealth = (): { version: SidebarVersionInfo } => {
  // Provenance lives on the coordinator, not the bundle: one client build serves every channel.
  const [build, setBuild] = useState<BuildInfo | null>(null);

  const [updateInfo, setUpdateInfo] = useState<UpdateInfo>({
    hasUpdate: false,
    label: null,
    title: null,
    url: null,
  });

  useEffect(() => {
    let mounted = true;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    const loadBuild = () => {
      const retry = () => {
        if (!mounted) return;
        const delay = Math.min(30_000, 1000 * 2 ** attempt);
        attempt += 1;
        retryTimer = setTimeout(loadBuild, delay);
      };
      void checkHealth()
        .then((health) => {
          if (!mounted) return;
          if (health.status === 'error') {
            retry();
            return;
          }
          setBuild({
            channel: resolveBuildChannel(health.buildChannel),
            commit: normalizeBuildCommit(health.buildCommit),
          });
        })
        .catch(retry);
    };
    loadBuild();
    return () => {
      mounted = false;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, []);

  // A main build compares commits; every other channel compares release tags.
  useEffect(() => {
    if (!build) return;
    let mounted = true;
    if (build.channel === 'main' && build.commit) {
      const current = build.commit;
      void fetchLatestMainCommit(current).then((latest) => {
        if (!mounted || !latest || !isNewerMainCommit(current, latest.sha)) return;
        setUpdateInfo({
          hasUpdate: true,
          label: latest.sha,
          title: `New main build ${latest.sha} available`,
          url: mainCompareUrl(current, latest.sha),
        });
      });
    } else {
      void fetchLatestRelease().then((rel) => {
        if (!mounted || !rel || !isNewerVersion(APP_VERSION, rel.latest)) return;
        setUpdateInfo({
          hasUpdate: true,
          label: `v${rel.latest}`,
          title: `New version v${rel.latest} available`,
          url: rel.url,
        });
      });
    }
    return () => {
      mounted = false;
    };
  }, [build]);

  const buildChannel = build?.channel ?? DEFAULT_BUILD_CHANNEL;
  const buildCommit = build?.commit ?? null;
  const versionLabel = formatBuildLabel(buildChannel, APP_VERSION, buildCommit);
  const footerVersionLabel =
    updateInfo.hasUpdate && buildChannel === 'main' ? 'main' : versionLabel;
  const versionHref =
    buildChannel === 'main' && buildCommit
      ? mainCommitUrl(buildCommit)
      : 'https://github.com/OtterBoops/agylity/releases';

  return {
    version: {
      buildChannel,
      buildCommit,
      versionLabel,
      footerVersionLabel,
      versionHref,
      updateInfo,
    },
  };
};
