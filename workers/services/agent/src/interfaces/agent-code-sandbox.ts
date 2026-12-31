export interface TransferReceipt {id:string; sha256:string; size:number}
export type TransferScope = {owner:number; key:string; index:number};
export type CodeSandboxInputFile = {name:string} & ({bytes:Uint8Array;transfer?:never}|{transfer:TransferReceipt;bytes?:never});

export interface CodeSandboxInspectImage {
  name: string;
  contentType: string;
  size: number;
  width?: number;
  height?: number;
  dataUrl: string;
}

export type CodeSandboxOutputFile = CodeSandboxInputFile & {contentType:string;size:number};

export interface CodeSandboxExecutionResult {
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  mountedInputs: string[];
  stdout: string;
  stderr: string;
  inspectImages: CodeSandboxInspectImage[];
  outputFiles: CodeSandboxOutputFile[];
}

export interface CodeSandboxInfo {
  status: "ok";
  python: string;
  isolation: string;
  packages: string[];
  fonts: {
    serif: boolean;
    sans: boolean;
  };
}

export interface AgentCodeSandboxPort {
  readonly configured: boolean;
  info(signal?: AbortSignal): Promise<CodeSandboxInfo>;
  readResult?(resultKey: string, signal?: AbortSignal, progress?: (stage:string, bytes:number)=>Promise<void>, transferOwner?:number): Promise<CodeSandboxExecutionResult>;
  execute(
    input: {
      code: string;
      resultKey?: string;
      /** Backend-derived tenant/conversation/run scope. Never accepted as a tool argument. */
      workspaceKey?: string;
      transferOwner?: number;
      inputs?: CodeSandboxInputFile[];
      timeoutSec?: number;
      progress?: (stage: string, bytes: number) => Promise<void>;
    },
    signal?: AbortSignal,
  ): Promise<CodeSandboxExecutionResult>;
}
