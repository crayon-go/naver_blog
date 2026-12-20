import { listAccounts, currentAccountKey } from "./account-context";
import { desk } from "./reader-strategy";

export function currentDesk() {
  return desk(listAccounts().findIndex(a => a.key === currentAccountKey()));
}
