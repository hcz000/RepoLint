const failure = (status, code, error) => ({ status, body: { code, error } });

export function repositoryError(error) {
  const { code, gitStage, stderr = '' } = error;
  const fatal = String(stderr).split(/\r?\n/).filter(line => /^(fatal|error): /i.test(line)).join('\n');
  if (code === 'REPOSITORY_PACK_TOO_LARGE') return failure(422, code, 'Git 对象包超过 128 MiB，停止扫描。');
  if (code === 'PACK_MONITOR_IO') return failure(500, code, '无法读取本地 Git 对象包目录或文件大小，已停止扫描。');
  if (code === 'FILE_LIST_TOO_LARGE') return failure(422, code, '文件树超过扫描上限（8 MiB、20,000 项或单条路径 8 KiB），未返回不完整清单。');
  if (code === 'RESPONSE_TOO_LARGE') return failure(422, code, '扫描结果超过 16 MiB 响应上限，未返回截断报告。');
  if (code === 'SCAN_DEADLINE') return failure(504, 'READ_TIMEOUT', '超过扫描时间上限。');

  if (code === 'ENOENT' && error.path === 'git') {
    return failure(500, 'GIT_NOT_INSTALLED', '找不到 Git。请安装 Git，并确认它在 PATH 中。');
  }
  if (code === 'ENOSPC' || /No space left on device|not enough space on the disk/i.test(fatal)) {
    return failure(507, 'DISK_FULL', '本机磁盘空间不足，无法读取文件清单。');
  }
  if (code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    if (gitStage === 'ls-tree' && error.message.startsWith('stdout ')) {
      return failure(422, 'FILE_LIST_TOO_LARGE', '文件清单超过 8 MiB 上限，未返回不完整的结果。');
    }
    return failure(502, 'GIT_OUTPUT_TOO_LARGE', 'Git 的输出超过上限，无法完成读取。');
  }
  if (error.killed || /Operation too slow|(?:Connection|Operation) timed out|Timeout was reached/i.test(fatal)) {
    return failure(504, 'READ_TIMEOUT', '读取超时。可能是网络慢或仓库文件树过大，目前无法确定。');
  }
  if (gitStage === 'clone') {
    const httpStatus = Number(fatal.match(/The requested URL returned error: (\d{3})\b/i)?.[1]);
    if (httpStatus === 429) return failure(429, 'REMOTE_RATE_LIMIT', '托管平台返回 HTTP 429：请求过多，请稍后重试。');
    if (httpStatus === 401 || httpStatus === 403) {
      return failure(httpStatus, 'REPOSITORY_ACCESS_DENIED', `托管平台返回 HTTP ${httpStatus}：当前匿名请求未获授权。请确认仓库可公开访问。`);
    }
    if (httpStatus === 404 || /(?:repository .* not found|could not read Username.*terminal prompts disabled)/i.test(fatal)) {
      return failure(404, 'REPOSITORY_NOT_VISIBLE', '匿名访问找不到仓库。它可能不存在、地址有误，或不是公开仓库；平台未提供足够信息区分。');
    }
    if (httpStatus === 410) return failure(410, 'REPOSITORY_GONE', '托管平台返回 HTTP 410：该仓库地址已不再提供访问。');
    if ((httpStatus >= 300 && httpStatus < 400) || /unable to update url base from redirection/i.test(fatal)) {
      return failure(502, 'REMOTE_REDIRECT', '仓库地址发生重定向。请改用仓库当前的公开地址。');
    }
    if (httpStatus >= 500) return failure(502, 'REMOTE_UNAVAILABLE', `托管平台返回 HTTP ${httpStatus}：服务暂不可用，请稍后重试。`);
    if (httpStatus) return failure(502, 'REMOTE_HTTP_ERROR', `托管平台返回 HTTP ${httpStatus}，没有提供可用的 Git 文件树。`);
    if (/Could not resolve (?:host|proxy)/i.test(fatal)) return failure(502, 'DNS_ERROR', '无法解析托管平台或代理地址，请检查本机 DNS 或代理设置。');
    if (/SSL|TLS|certificate/i.test(fatal)) return failure(502, 'TLS_ERROR', '无法与托管平台建立安全连接，请检查证书或代理设置。');
    if (/Failed to connect|Could not connect|Connection (?:refused|reset)|Recv failure|early EOF/i.test(fatal)) {
      return failure(502, 'REMOTE_CONNECTION_ERROR', '无法连接托管平台，或连接在传输中断开。请检查网络后重试。');
    }
    return failure(502, 'GIT_FETCH_ERROR', 'Git 未能获取仓库，未返回可识别的原因。');
  }
  if (gitStage === 'rev-parse' && /Needed a single revision|unknown revision/i.test(fatal)) {
    return failure(422, 'DEFAULT_BRANCH_UNAVAILABLE', '无法定位仓库默认分支的提交，请检查仓库的默认分支设置。');
  }
  if (gitStage) return failure(500, 'GIT_TREE_ERROR', 'Git 未能读取默认分支的文件树，未返回可识别的原因。');
  if (code === 'EBUSY' || code === 'ENOTEMPTY') return failure(500, 'TEMP_DIRECTORY_BUSY', '本机临时目录无法清理，可能仍被其他进程占用。请稍后重试。');
  if (code === 'EACCES' || code === 'EPERM') return failure(500, 'LOCAL_PERMISSION_DENIED', '本地服务缺少文件或临时目录的访问权限。');
  return failure(500, 'LOCAL_READ_ERROR', '本地服务无法完成读取或清理临时目录，未返回可识别的原因。');
}
