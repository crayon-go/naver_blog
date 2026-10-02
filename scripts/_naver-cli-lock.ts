// 터미널 스크립트의 네이버 작업을 대시보드 서버와 같은 락으로 묶는다(2026-09-27).
//
// 서버가 한 계정으로 자동실행 중일 때 터미널에서 다른 계정 로그인·발행을 돌리면 한 기기에서
// 두 계정이 동시에 네이버를 건드린다. naver-operation-lock의 프로세스 간 표지로 서로를 확인하고,
// 바쁘면 기다리지 않고 멈춘다 — 끝난 뒤 다시 실행하면 된다.
import { NaverOperationBusyError, runNaverOperation } from "../src/lib/naver-operation-lock";
import { runWithTrigger } from "../src/lib/run-trigger";

export async function withNaverCliLock<T>(owner: string, label: string, task: () => Promise<T>): Promise<T> {
  try {
    return await runWithTrigger("cli", () => runNaverOperation(`cli:${owner}`, label, task));
  } catch (error) {
    if (error instanceof NaverOperationBusyError) {
      console.error(`[${owner}] ✖ ${error.message} 끝난 뒤 다시 실행하세요.`);
      process.exit(1);
    }
    throw error;
  }
}
