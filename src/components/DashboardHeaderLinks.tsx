import type { CSSProperties } from 'react';
import { useT } from '../i18n/locale';
import { theme } from '../theme';
import { Icon } from './icons';

const PROJECT_REPOSITORY_URL = 'https://github.com/jiahao07A/AgentEditing';

export function DashboardHeaderLinks() {
  const t = useT();
  return (
    <a
      href={PROJECT_REPOSITORY_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={t('GitHub 仓库')}
      data-tip={t('GitHub 仓库')}
      data-cc-titlebar-control="true"
      className="cc-header-btn cc-tip cc-tip-r"
      style={githubLink}
    >
      <Icon name="github" size={16} />
    </a>
  );
}

const iconButton: CSSProperties = {
  background: 'none', border: 'none', color: theme.textDim, cursor: 'pointer', padding: 6,
  borderRadius: 6, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
};
const githubLink: CSSProperties = { ...iconButton, textDecoration: 'none' };
