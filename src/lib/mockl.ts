// The demo data in both languages: ZE("中文", "English") is the text of the current interface language. Data built
// when the demo loads follows `?lang=`; what the demo backend answers later follows the language at that moment.
import { isEn } from "./i18n";

export const ZE = (zh: string, en: string): string => (isEn() ? en : zh);
