import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { __testSetReserveTime } from "../src/lib/naver-publisher";

// Synthetic DOM only. No login state, application server, or publisher entry point.
let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); });
after(async () => { await browser?.close(); });

async function withCalendar(afterDate: string, run: (page: Page) => Promise<void>, setup = "") {
  const context = await browser.newContext({ offline: true, serviceWorkers: "block" });
  const requests: string[] = [];
  await context.route("**/*", (route) => {
    requests.push(route.request().url());
    return route.abort();
  });
  const page = await context.newPage();
  // Ensure the production code supplies its own bounds rather than relying on this default.
  page.setDefaultTimeout(30_000);
  try {
    await page.setContent(`
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
      <button class="publish_btn__mock" onclick="window.reopens++">Open</button>
      <section class="layer_publish__mock">
        <input id="category" value="42"><input id="visibility" value="private">
        <div class="option_time__mock">
          <label class="radio_label__mock"><input type="radio" name="mode" class="radio_item__mock"
            data-testid="preTimeRadioBtn">Reserve</label>
          <input class="input_date__mock" readonly value="2026-09-01">
          <select class="hour_option__mock"><option value="00">00</option><option value="09">09</option></select>
          <select class="minute_option__mock"><option value="00">00</option><option value="20">20</option></select>
        </div>
        <button class="confirm_btn__mock" onclick="window.submits++">Publish</button>
      </section>
      <div class="ui-datepicker" hidden>
        <div class="ui-datepicker-header">
          <span class="ui-datepicker-year">2026</span><span class="ui-datepicker-month">September</span>
        </div>
        <button class="ui-datepicker-prev">Prev</button><button class="ui-datepicker-next">Next</button>
        <button class="ui-state-default">18</button>
      </div>
      <script>
        window.reopens = 0; window.submits = 0; window.escapes = 0; window.dayClicks = 0; window.nextClicks = 0;
        document.addEventListener('keydown', e => { if (e.key === 'Escape') window.escapes++; });
        const panel = document.querySelector('section');
        const date = document.querySelector('.input_date__mock');
        const hour = document.querySelector('select.hour_option__mock');
        const minute = document.querySelector('select.minute_option__mock');
        const radio = document.querySelector('[data-testid="preTimeRadioBtn"]');
        const calendar = document.querySelector('.ui-datepicker');
        date.onclick = () => { calendar.hidden = false; };
        document.querySelector('.ui-datepicker-next').onclick = () => {
          window.nextClicks++;
          calendar.querySelector('.ui-datepicker-month').textContent = 'October';
        };
        document.querySelector('.ui-state-default').onclick = () => {
          window.dayClicks++;
          date.value = '2026-10-18';
          calendar.hidden = true;
          ${afterDate}
        };
        ${setup}
      </script>
    `);
    await run(page);
    assert.deepEqual(await page.evaluate(() => {
      const counters = window as unknown as Record<string, number>;
      return [counters.reopens, counters.submits, counters.escapes, counters.dayClicks, counters.nextClicks];
    }), [0, 0, 0, 1, 1]);
    assert.equal(await page.locator("#category").inputValue(), "42");
    assert.equal(await page.locator("#visibility").inputValue(), "private");
    assert.deepEqual(requests, []);
  } finally {
    await context.close();
  }
}

const target = () => new Date(2026, 9, 18, 9, 27, 45, 123);

test("clipped calendar scrolls to the day instead of clicking the editor underneath", async () => {
  await withCalendar("", async (page) => {
    await __testSetReserveTime(page, target());
    assert.equal(await page.evaluate(() => (window as unknown as { hitEditor: boolean }).hitEditor), true);
    assert.ok(await page.evaluate(() => (window as unknown as { dayScroll: number }).dayScroll > 0));
    assert.equal(await page.locator('.input_date__mock').inputValue(), '2026-10-18');
    assert.equal(await page.locator('.hour_option__mock').inputValue(), '09');
    assert.equal(await page.locator('.minute_option__mock').inputValue(), '20');
  }, `
    const scroll = document.createElement('div');
    scroll.id = 'calendar-scroll'; scroll.style.cssText = 'height:80px;overflow:auto;width:350px';
    calendar.before(scroll); scroll.append(calendar);
    const floor = document.createElement('div'); floor.className = 'se-canvas-bottom'; floor.style.height = '500px'; scroll.after(floor);
    const day = calendar.querySelector('.ui-state-default'); day.style.cssText = 'display:block;margin-top:180px';
    day.addEventListener('mousedown', () => { window.dayScroll = scroll.scrollTop; });
    document.querySelector('.ui-datepicker-next').addEventListener('click', () => {
      const r = day.getBoundingClientRect(); window.hitEditor = document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === floor;
    });
    floor.addEventListener('mousedown', () => { panel.remove(); calendar.remove(); });
  `);
});

test("hidden calendars and unavailable duplicate dates are not clicked", async () => {
  await withCalendar("", async (page) => {
    await __testSetReserveTime(page, target());
    assert.equal(await page.locator('.input_date__mock').inputValue(), '2026-10-18');
  }, `
    const hidden = calendar.cloneNode(true); hidden.hidden = true;
    hidden.querySelector('.ui-datepicker-year').textContent = '2020'; calendar.before(hidden);
    const otherMonth = document.createElement('div'); otherMonth.className = 'ui-datepicker-other-month';
    otherMonth.innerHTML = '<button class="ui-state-default">18</button>';
    calendar.prepend(otherMonth);
    const disabled = document.createElement('button'); disabled.className = 'ui-state-default'; disabled.disabled = true; disabled.textContent = '18'; calendar.prepend(disabled);
  `);
});

test("unchanged or incorrect date blocks time selection", async () => {
  await withCalendar("date.value = '2026. 09. 18';", async (page) => {
    await assert.rejects(__testSetReserveTime(page, target()), /stage=after-date.*예약 날짜가 목표와 다릅니다/);
    assert.equal(await page.locator('.hour_option__mock').inputValue(), '00');
  });
});

test("date or hour reset by minute change blocks completion", async () => {
  await withCalendar("minute.onchange = () => { hour.value = '00'; };", async (page) => {
    await assert.rejects(__testSetReserveTime(page, target()), /stage=verify.*예약 날짜·시간이 유지되지/);
  });
});

test("a fully removed panel reports zero controls without reopening", async () => {
  await withCalendar("panel.before(document.querySelector('#category'), document.querySelector('#visibility')); panel.remove(); calendar.remove();", async (page) => {
    await assert.rejects(__testSetReserveTime(page, target()), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /stage=after-date/);
      const snapshot = JSON.parse(error.message.match(/state=(.*); /)![1]);
      for (const state of Object.values(snapshot) as { count: number }[]) assert.equal(state.count, 0);
      return true;
    });
  });
});

for (const [name, afterDate] of [
  ["normal date navigation and rounded time", ""],
  ["temporarily detached reservation widget after date click", `
    const widget = date.parentElement; widget.remove();
    setTimeout(() => { panel.append(widget); }, 900);
  `],
  ["delayed replacement of time controls", `
    const hourCopy = hour.cloneNode(true), minuteCopy = minute.cloneNode(true);
    hour.remove(); minute.remove();
    setTimeout(() => { date.after(hourCopy, minuteCopy); }, 900);
  `],
  ["temporarily hidden/disabled controls and delayed option", `
    hour.hidden = true; minute.disabled = true;
    const option = hour.querySelector('[value="09"]'); option.remove();
    setTimeout(() => { hour.hidden = false; hour.append(option); minute.disabled = false; }, 900);
  `],
] as const) {
  test(name, { timeout: 15_000 }, async () => {
    await withCalendar(afterDate, async (page) => {
      const when = target();
      const original = when.getTime();
      await __testSetReserveTime(page, when);
      assert.equal(when.getTime(), original);
      assert.equal(await page.locator(".input_date__mock").inputValue(), "2026-10-18");
      assert.equal(await page.locator(".hour_option__mock").inputValue(), "09");
      assert.equal(await page.locator(".minute_option__mock").inputValue(), "20");
      assert.equal(await page.locator('[data-testid="preTimeRadioBtn"]').isChecked(), true);
    });
  });
}

const failures = [
  { name: "panel disappears", mutation: "panel.hidden = true;", stage: "after-date", control: "panel", field: "visible", value: false },
  { name: "reservation mode lost", mutation: "radio.checked = false;", stage: "after-date", control: "radio", field: "checked", value: false },
  { name: "hour removed", mutation: "hour.remove();", stage: "hour", control: "hour", field: "count", value: 0 },
  { name: "hour hidden", mutation: "hour.hidden = true;", stage: "hour", control: "hour", field: "visible", value: false },
  { name: "hour disabled", mutation: "hour.disabled = true;", stage: "hour", control: "hour", field: "disabled", value: true },
  { name: "requested hour missing", mutation: "hour.querySelector('[value=\"09\"]').remove();", stage: "hour", control: "hour", field: "options", value: [{ value: "00", disabled: false }] },
  { name: "minute removed", mutation: "minute.remove();", stage: "minute", control: "minute", field: "count", value: 0 },
] as const;

for (const scenario of failures) {
  test(`${scenario.name}: bounded failure with state, no reopen`, { timeout: 15_000 }, async () => {
    await withCalendar(scenario.mutation, async (page) => {
      const start = Date.now();
      await assert.rejects(__testSetReserveTime(page, target()), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, new RegExp(`stage=${scenario.stage}, target=2026-10-18 09:20`));
        assert.ok(error.cause instanceof Error, "original Playwright/guard failure retained");
        const snapshot = error.message.match(/state=(.*); /)?.[1];
        assert.ok(snapshot);
        const state = JSON.parse(snapshot);
        const observed = scenario.field === "count"
          ? state[scenario.control].count
          : state[scenario.control].elements[0][scenario.field];
        assert.deepEqual(observed, scenario.value);
        assert.equal(state.date.elements[0].value, "2026-10-18");
        if (scenario.stage === "minute") assert.equal(state.hour.elements[0].value, "09");
        else assert.equal(state.minute.elements[0].value, "00");
        return true;
      });
      assert.ok(Date.now() - start < 10_000, "does not wait for the 30-second default timeout");
    });
  });
}
