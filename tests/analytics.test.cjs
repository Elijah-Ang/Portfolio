const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(process.env.HEDGEGUARD_TEST_HTML ?? path.join(__dirname, '../index.html'), 'utf8');
const analyticsScript = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const header = 'Date,PortfolioClose (TEST),HedgeClose (HEDGE)';

function loadAnalytics(globals = {}) {
    const context = vm.createContext({ window: { addEventListener() {} }, ...globals });
    vm.runInContext(analyticsScript, context);
    return vm.runInContext(`({
        parseCSV, calculateReturns, calculateRollingBeta, calculateStrategyPerformance,
        calculateKPIs, getStressEvents, getMonthlyReturns, getMonthlyBoxPlotData,
        getHistogramData, fetchYahooFinanceData,
        formatCSVDate: typeof formatCSVDate === 'function' ? formatCSVDate : formatDateToMMDDYY
    })`, context);
}

const dateKey = date => date.toISOString().slice(0, 10);
const closeTo = (actual, expected, tolerance = 1e-10) => {
    assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance, `Expected ${actual} within ${tolerance} of ${expected}`);
};

function dailyReturns(portfolio, hedge) {
    return portfolio.map((rPort, index) => ({
        date: new Date(Date.UTC(2024, 0, index + 2)), rPort, rHedge: hedge[index]
    }));
}

test('CSV orders calendar dates and coalesces matching closes on the same date', () => {
    const { parseCSV, calculateReturns } = loadAnalytics();
    const prices = parseCSV([
        header,
        '3/1/24,"$1,331",121',
        '2/29/2024,"$1,210",',
        '2/28/24,"$1,100",100',
        '2/29/24,,110',
        '02/28/2024,1100,1e2',
        '2/30/24,5000,5000'
    ].join('\r\n'));

    assert.deepEqual(Array.from(prices, row => dateKey(row.date)), ['2024-02-28', '2024-02-29', '2024-03-01']);
    const returns = calculateReturns(prices);
    assert.equal(returns.length, 2);
    for (const day of returns) {
        closeTo(day.rPort, 0.10);
        closeTo(day.rHedge, 0.10);
    }
});

test('CSV rejects conflicting closes for the same instrument and date', () => {
    const { parseCSV } = loadAnalytics();
    assert.throws(() => parseCSV(`${header}\n1/2/24,100,100\n01/02/2024,101,100`), /Conflicting closing prices/);
});

test('missing, malformed and nonpositive closes never bridge an explicit missing session', () => {
    const { parseCSV, calculateReturns } = loadAnalytics();
    const prices = parseCSV([
        header,
        '1/2/24,100,100',
        '1/3/24,200',
        '1/4/24,999bad,200',
        '1/5/24,200,0',
        '1/8/24,220,110',
        '1/9/24,242,99',
        '1/10/24,,',
        '1/11/24,500,160'
    ].join('\n'));

    const returns = calculateReturns(prices);
    assert.deepEqual(Array.from(returns, row => dateKey(row.date)), ['2024-01-09']);
    assert.equal(dateKey(returns[0].previousDate), '2024-01-08');
    closeTo(returns[0].rPort, 0.10);
    closeTo(returns[0].rHedge, -0.10);
});

test('NAV compounds funded returns and drawdown uses the running peak including initial capital', () => {
    const { calculateStrategyPerformance } = loadAnalytics();
    const returns = dailyReturns([-0.10, 0.20, -0.05], [-0.05, 0.04, 0.02]);
    const data = calculateStrategyPerformance(returns, [null, null, 2], 1, 100);

    closeTo(data[0].unhedged, 90);
    closeTo(data[0].ddUnhedged, -0.10);
    closeTo(data[1].unhedged, 108);
    closeTo(data[2].unhedged, 102.60);
    closeTo(data[2].ddUnhedged, -0.05);
    closeTo(data[2].static, 102.486);
    closeTo(data[2].rDynamic, -0.09);
    closeTo(data[2].dynamic, 98.28);
});

test('KPI card uses geometric annual return, sample volatility, and arithmetic Sharpe', () => {
    const { calculateKPIs, calculateStrategyPerformance } = loadAnalytics();
    const data = calculateStrategyPerformance(dailyReturns([0.10, -0.05], [0.02, -0.01]), [null, null], 1, 100);
    const kpis = calculateKPIs(data, 100);

    closeTo(kpis.unhedged.retVal, (1.045 ** 126 - 1) * 100, 1e-8);
    closeTo(kpis.unhedged.volVal, Math.sqrt(0.01125 * 252) * 100);
    closeTo(kpis.unhedged.ddVal, -5);
    assert.equal(kpis.unhedged.sharpe, '3.74');
    closeTo(kpis.static.retVal, (1.0368 ** 126 - 1) * 100, 1e-8);
    closeTo(kpis.static.ddVal, -4);
});

test('single observations retain precise NAV and drawdown, while undefined risk statistics are unavailable', () => {
    const { calculateKPIs, calculateStrategyPerformance } = loadAnalytics();
    const single = calculateStrategyPerformance(dailyReturns([-0.10], [0]), [null], 0, 0.01);
    closeTo(single[0].unhedged, 0.009);
    const short = calculateKPIs(single, 0.01).unhedged;
    closeTo(short.retVal, (0.9 ** 252 - 1) * 100);
    assert.equal(short.dd, '-10.0%');
    assert.equal(short.vol, 'N/A');
    assert.equal(short.sharpe, 'N/A');
    assert.equal(calculateKPIs([], 100).unhedged.ret, 'N/A');

    const flat = calculateStrategyPerformance(dailyReturns([0.02, 0.02, 0.02], [0, 0, 0]), [null, null, null], 0, 100);
    const flatKPIs = calculateKPIs(flat, 100).unhedged;
    assert.equal(flatKPIs.volVal, 0);
    assert.equal(flatKPIs.sharpe, 'N/A');
});

test('a zero or negative account balance never generates new positions or fabricated recovery', () => {
    const { calculateKPIs, calculateStrategyPerformance } = loadAnalytics();
    const losses = dailyReturns([0.10, 0.10], [0.65, 0.65]);
    const data = calculateStrategyPerformance(losses, [2, 2], 2, 100);
    for (const key of ['static', 'dynamic']) {
        closeTo(data[0][key], -20);
        closeTo(data[1][key], -20);
        const kpi = calculateKPIs(data, 100)[key];
        assert.equal(kpi.ret, 'N/A');
        assert.equal(kpi.vol, 'N/A');
        closeTo(kpi.ddVal, -120);
    }
    assert.equal(data[1].rStatic, null);
    assert.equal(data[1].rDynamic, null);

    const zero = calculateStrategyPerformance(dailyReturns([0, 0.10], [0.50, 0]), [null, null], 2, 100);
    assert.equal(zero[0].static, 0);
    assert.equal(zero[1].rStatic, null);
    assert.equal(calculateKPIs(zero, 100).static.ret, '-100.0%');
});

test('rolling beta keeps a signed hedge ratio and cannot see the return it hedges', () => {
    const { calculateRollingBeta } = loadAnalytics();
    const hedge = [-0.02, 0, 0.02, -0.01, 0.03];
    const returns = dailyReturns(hedge.map(value => 0.003 - 1.5 * value), hedge);
    const original = calculateRollingBeta(returns, 3);
    assert.deepEqual(Array.from(original.slice(0, 3)), [null, null, null]);
    closeTo(original[3], -1.5);

    returns[3].rPort = 0.80;
    const changed = calculateRollingBeta(returns, 3);
    closeTo(changed[3], -1.5);
    assert.ok(Math.abs(changed[4] - original[4]) > 1);
});

test('60- and 90-return windows warm up at their specified indices and zero variance leaves beta unavailable', () => {
    const { calculateRollingBeta, calculateStrategyPerformance } = loadAnalytics();
    const hedge = Array.from({ length: 95 }, (_, index) => [-0.02, 0.01, 0.03][index % 3]);
    const portfolio = hedge.map(value => 0.001 + 2 * value);
    const returns = dailyReturns(portfolio, hedge);
    const sixty = calculateRollingBeta(returns);
    const ninety = calculateRollingBeta(returns, 90);
    assert.ok(sixty.slice(0, 60).every(beta => beta === null));
    assert.ok(ninety.slice(0, 90).every(beta => beta === null));
    closeTo(sixty[60], 2);
    closeTo(ninety[90], 2);
    const performance = calculateStrategyPerformance(returns, sixty, 1, 100);
    closeTo(performance[59].rDynamic, portfolio[59]);
    closeTo(performance[60].rDynamic, 0.001);

    const constantHedge = hedge.map((_, index) => 0.02 + (index % 2) * Number.EPSILON / 4);
    const flatReturns = dailyReturns(portfolio, constantHedge);
    const undefinedBetas = calculateRollingBeta(flatReturns);
    assert.ok(undefinedBetas.every(beta => beta === null));
    assert.equal(calculateStrategyPerformance(flatReturns, undefinedBetas, 1, 100)[60].rDynamic, portfolio[60]);
});

test('heatmap and dispersion share compounded returns on the stated calendar date', () => {
    const { getMonthlyReturns, getMonthlyBoxPlotData, calculateStrategyPerformance } = loadAnalytics();
    const rows = [
        ['2023-02-01', 0.10], ['2023-02-02', -0.10], ['2024-01-31', -0.02],
        ['2024-02-01', 0.05], ['2025-02-01', 0.20]
    ].map(([date, rPort]) => ({ date: new Date(date), rPort, rHedge: 0 }));

    const monthly = getMonthlyReturns(rows);
    assert.equal(monthly[2023][0], null);
    closeTo(monthly[2023][1], -1);
    closeTo(monthly[2024][0], -2);
    closeTo(monthly[2024][1], 5);
    const february = getMonthlyBoxPlotData(rows).find(month => month.month === 'Feb');
    closeTo(february.min, -1);
    closeTo(february.q1, 2);
    closeTo(february.median, 5);
    closeTo(february.q3, 12.5);
    closeTo(february.max, 20);
    assert.equal(calculateStrategyPerformance(rows, [], 0, 100)[3].displayDate,
        new Intl.DateTimeFormat(undefined, { timeZone: 'UTC' }).format(rows[3].date));
});

test('histogram bins count each return once in percentage points, including outliers', () => {
    const { getHistogramData } = loadAnalytics();
    const returns = [-0.011, -0.005, 0, 0.0049, 0.005, 0.0051];
    const histogram = getHistogramData(returns.map(rPort => ({ rPort })));
    const occupied = Array.from(histogram.filter(bin => bin.count > 0), bin => [bin.range, bin.count]);
    assert.deepEqual(occupied, [['-1.5', 1], ['-0.5', 1], ['0.0', 2], ['0.5', 2]]);

    const outliers = getHistogramData([...returns, 40].map(rPort => ({ rPort })));
    assert.ok(outliers.length <= 502);
    assert.equal(outliers.reduce((sum, bin) => sum + bin.count, 0), 7);
});

test('stress ranking keeps the five weakest unhedged sessions and their original indices', () => {
    const { getStressEvents } = loadAnalytics();
    const rows = [0.10, -0.10, -0.15, 0, 0.05, -0.02, -0.08].map((rUnhedged, originalIndex) => ({ rUnhedged, originalIndex }));
    assert.deepEqual(Array.from(getStressEvents(rows), row => row.originalIndex), [2, 1, 6, 5, 3]);
    assert.equal(rows[0].originalIndex, 0);
});

test('ticker reads the quoted close on the exchange date and applies the inclusive requested range', async () => {
    let requestedUrl;
    const timestamps = ['2023-12-31T21:00Z', '2024-01-01T21:00Z', '2024-01-02T21:00Z', '2024-01-03T21:00Z', '2024-01-04T21:00Z']
        .map(value => Date.parse(value) / 1000);
    const payload = { chart: { result: [{
        meta: { exchangeTimezoneName: 'Pacific/Auckland' },
        timestamp: timestamps,
        indicators: {
            quote: [{ close: [100, 110, null, 121, 133] }],
            adjclose: [{ adjclose: [200, 220, 240, 260, 280] }]
        }
    }] } };
    const { fetchYahooFinanceData } = loadAnalytics({ fetch: async url => {
        requestedUrl = new URL(new URL(url).searchParams.get('url'));
        return { ok: true, text: async () => JSON.stringify(payload) };
    } });

    const data = await fetchYahooFinanceData('test', '2024-01-02', '2024-01-04');
    assert.deepEqual(Array.from(data, point => [point.date, point.close]), [
        ['2024-01-02', 110], ['2024-01-03', null], ['2024-01-04', 121]
    ]);
    assert.equal(requestedUrl.pathname, '/v8/finance/chart/TEST');
    assert.equal(requestedUrl.searchParams.get('interval'), '1d');
    assert.equal(Number(requestedUrl.searchParams.get('period1')), Date.parse('2024-01-01') / 1000);
    assert.equal(Number(requestedUrl.searchParams.get('period2')), Date.parse('2024-01-06') / 1000);
});

test('generated CSV dates outside the two-digit year range round-trip without changing century', () => {
    const { formatCSVDate, parseCSV } = loadAnalytics();
    for (const date of ['1949-12-31', '1950-01-01', '2024-02-29', '2050-01-01']) {
        assert.equal(dateKey(parseCSV(`${header}\n${formatCSVDate(date)},100,100`)[0].date), date);
    }
    assert.equal(formatCSVDate('2024-02-29'), '2/29/24');
});
