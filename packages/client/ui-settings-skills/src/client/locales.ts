import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Skill publishing page copy. */
    'settings.skills': SkillUploadLocaleKey
  }
}

/** Copy for the skill publishing tab. */
export const zh = {
  tab: '技能上传',
  intro: '把本机的技能发布到部门技能仓库。仓库没有的技能上传，已上传的可以更新成这一版，也可以删除你自己上传的那份。',
  departmentHint: '技能会落在 skills/<你的部门>/<技能名>/ 下，并记录上传者。其他同事在技能管理器里按需安装，不会被强制同步。',
  unavailable: '这台机器没有安装技能仓库插件，无法上传。',
  loading: '读取中…',
  empty: '本机技能目录里没有可上传的技能。',
  refresh: '刷新',
  upload: '上传',
  uploading: '上传中…',
  update: '更新',
  updating: '更新中…',
  remove: '删除',
  removing: '删除中…',
  removed: '已删除 {count} 个文件',
  files: '共 {count} 个文件',
  version: 'v{version}',
  noVersion: '未标注版本',
  stateNew: '未上传',
  statePublished: '已上传',
  stateAhead: '本地更新（仓库 {version}）',
  stateBehind: '仓库更新（{version}）',
  statePublishedVersion: '仓库版本 {version}',
  written: '已上传 {count} 个文件',
  unchanged: '{count} 个文件已存在且内容相同',
  conflicts: '{count} 个文件与仓库里的不同，未覆盖',
  skipped: '{count} 个文件超过单次上传上限，已跳过',
  failed: '操作失败：{reason}',
  loadFailed: '读取技能失败：{reason}',
  departmentSection: '部门里的技能',
  departmentSectionHint: '这些是各部门已经发布的技能，安装请在技能管理器里选择。',
  departmentEmpty: '仓库里还没有部门技能。',
  uploader: '由 {name} 上传',
  uploaderUnknown: '上传者未记录',
  notOwned: '不是你上传的，不能删除',
}

import type {} from '@deepseek-ai/dsh-client-ui-slots/client'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Skill publishing page copy. */
    'settings.skills': SkillUploadLocaleKey
  }
}

/** Copy for the skill publishing tab. */
export const en = {
  tab: 'Skill upload',
  intro: 'Publish a skill from this machine into the department skill repository. Upload one the repository does not hold yet, update it to this version, or delete the copy you published.',
  departmentHint: 'Skills land under <your department>/<skill name>/ with the uploader recorded. Colleagues install them from the skills manager when they want them; nothing is synced by force.',
  unavailable: 'The skill repository plugin is not installed on this machine, so nothing can be published.',
  loading: 'Reading…',
  empty: 'No skill in the local skills directory can be published.',
  refresh: 'Refresh',
  upload: 'Upload',
  uploading: 'Uploading…',
  update: 'Update',
  updating: 'Updating…',
  remove: 'Delete',
  removing: 'Deleting…',
  removed: '{count} files deleted',
  files: '{count} files',
  version: 'v{version}',
  noVersion: 'no version',
  stateNew: 'Not published',
  statePublished: 'Published',
  stateAhead: 'Local is newer (repository {version})',
  stateBehind: 'Repository is newer ({version})',
  statePublishedVersion: 'repository {version}',
  written: '{count} files uploaded',
  unchanged: '{count} files already matched',
  conflicts: '{count} files differ from the repository and were left alone',
  skipped: '{count} files were too large for one request and were skipped',
  failed: 'The action failed: {reason}',
  loadFailed: 'Reading the skills failed: {reason}',
  departmentSection: 'Skills in the departments',
  departmentSectionHint: 'These are already published by a department. Install one from the skills manager.',
  departmentEmpty: 'No department has published a skill yet.',
  uploader: 'uploaded by {name}',
  uploaderUnknown: 'no uploader recorded',
  notOwned: 'not yours, so it stays',
}

/** Every copy string the skills tab renders. */
export type SkillUploadLocaleKey = keyof typeof zh
