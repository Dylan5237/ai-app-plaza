export interface DomainDiagnostic {
  code: string;
  ruleId: string;
  path?: string;
  field?: string;
  line?: number;
  column?: number;
  suggestion: string;
}

export function publicationEditInProgress() {
  return new DomainError(409, 'PUBLICATION_EDIT_IN_PROGRESS', '该预览正在保存资料修订，请等待保存完成后再操作。');
}

export function operationCancelled() {
  return new DomainError(409, 'OPERATION_CANCELLED', '原上传占位已取消，请使用新的发布请求重试。');
}

export class DomainError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly diagnostics?: DomainDiagnostic[];

  constructor(statusCode: number, code: string, message: string, diagnostics?: DomainDiagnostic[]) {
    super(message);
    this.name = "DomainError";
    this.statusCode = statusCode;
    this.code = code;
    this.diagnostics = diagnostics;
  }
}
