// Shadowrocket merged script v15: v14 + limited-time task
// (限时任务领赠币, scanThreeVideo). Verified live 2026-12-06: bare
// scan pairs at a 0s gap counted (finished 1->2->3) and the 3rd
// mark=1 flipped rewardGranted=true — the 6赠币 grant is automatic,
// no claim call. The module probes state via mark=0 (which returns
// state without incrementing) and loops rounds/pairs with guards;
// absent or finished tasks exit silently after one probe.
// v14 removed all artificial delays (live probe: back-to-back scan
// pair still counts at a 0s gap) and restricted ad-task claims to
// 赠币 + 体验会员 only (Yan, 2026-12-06).
// v13 added the task-centre ad browsing task (免费领好礼): giftList
// taskInfo {all:4, finished:N}; each browse = scan?mark=0 (NO scene
// param) -> scan?mark=1, finished+1; no S2S check. At finished=4 all
// gifts become claimable (userGiftStatus=1) but only ONE claim per
// round: bare GET getGift?giftId=X, then taskInfo resets to 0.
// Max 2 rounds per run. v12 added the daily video lottery (scene=2),
// also verified live 2026-12-06 (won 赠币x3 in replay).
// v11 base: v9 + one notification per completed gift/fill/video, so
// progress is visible in real time. $done() stays at the end (async v10
// was killed on $done - see log).
// Trigger: http-request on eventv3.reader.qq.com/activity/new_welfare/init
// Flow: open Welfare Centre -> init fires -> save Cookie -> claim 12 gifts
// (scan x3 + getGift each) -> fillCheck most recent missed day -> daily
// watch-video up to 4x -> video lottery (max 3/day) -> ad browsing task
// (max 2 rounds) -> limited-time 3-video task -> notify result ->
// $done() lets init proceed.
// NOTE: v4 removes all artificial delays - requests run back-to-back,
// only network round-trip (~300-500ms via Cox1) spaces them. Expect ~10s.
// because $done() is only called at the end. That is the trade-off for
// "switch account -> auto claim" with no manual run.
// If the page times out, fall back to the separate cron script v2.
var INIT_URL = 'https://eventv3.reader.qq.com/activity/new_welfare/init?notify=1';
var SCAN_URL = 'https://ih5.reader.qq.com/api/comAds/scan?mark=0&scene=1';
var FILLCHECK_URL = 'https://eventv3.reader.qq.com/activity/new_welfare/fillCheck?date=';
var GET_CTN_URL = 'https://eventv3.reader.qq.com/activity/new_welfare/getCtnVideoTask';
var RECEIVE_CTN_URL = 'https://eventv3.reader.qq.com/activity/new_welfare/receiveCtnVideo';
var LOTTERY_LIST_URL = 'https://ih5.reader.qq.com/api/comAds/lotteryGiftList';
var LOTTERY_SCAN0_URL = 'https://ih5.reader.qq.com/api/comAds/scan?scene=2&mark=0';
var LOTTERY_SCAN1_URL = 'https://ih5.reader.qq.com/api/comAds/scan?scene=2&mark=1';
var LOTTERY_DRAW_URL = 'https://ih5.reader.qq.com/api/comAds/lotteryGetGift';
var AD_LIST_URL = 'https://ih5.reader.qq.com/api/comAds/giftList';
var AD_SCAN0_URL = 'https://ih5.reader.qq.com/api/comAds/scan?mark=0';
var AD_SCAN1_URL = 'https://ih5.reader.qq.com/api/comAds/scan?mark=1';
var AD_GETGIFT_URL = 'https://ih5.reader.qq.com/api/comAds/getGift?giftId=';
var AD_MAX_ROUNDS = 2;
var AD_MAX_BROWSES = 12;
var THREE_URL = 'https://ih5.reader.qq.com/api/comAds/scanThreeVideo?';
var THREE_MAX_PAIRS = 10;
var UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) QQReader';

var headers0 = ($request && $request.headers) || {};
var cookie = headers0['Cookie'] || headers0['cookie'] || '';
if (!cookie) {
  $notification.post('QQ阅读自动领奖', '没抓到 Cookie', 'init 请求里没有 Cookie 头');
  $done({});
} else {
  $persistentStore.write(cookie, 'qqreader_cookie');
  var lockKey = 'qqreader_lock_' + cookie.slice(-16);
  var lastRun = parseInt($persistentStore.read(lockKey) || '0', 10);
  var nowMs = Date.now();
  var deduped = (nowMs - lastRun < 60000);
  if (!deduped) $persistentStore.write('' + nowMs, lockKey);
  var headers = {
    'Cookie': cookie,
    'User-Agent': UA,
    'Accept': 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh-Hans;q=0.9',
    'Referer': 'https://ih5.reader.qq.com/h5/taskCenter'
  };
  var ok = 0, fail = 0, receiveBefore = 0, fillMsg = '无漏签', ctnOk = 0;
  var lotteryWins = [], lotteryMsg = '';
  var adWins = [], adMsg = '', adBrowses = 0;
  var threeText = '', threePairs = 0;

  function get(url, cb) {
    $httpClient.get({ url: url, headers: headers }, function (error, response, data) {
      if (error) { cb(null); return; }
      try { cb(JSON.parse(data)); } catch (e) { cb(null); }
    });
  }
  function todayStr() {
    var d = new Date();
    var m = '' + (d.getMonth() + 1);
    var day = '' + d.getDate();
    if (m.length < 2) m = '0' + m;
    if (day.length < 2) day = '0' + day;
    return '' + d.getFullYear() + m + day;
  }
  // Unfillable fill dates: remembered per account per day, so a date that
  // returned code -2 (cannot fill) is never retried the same day.
  var acctKey = cookie.slice(-16);
  function nofillKey() { return 'qqreader_nofill_' + acctKey + '_' + todayStr(); }
  function isNofill(date) {
    var list = ($persistentStore.read(nofillKey()) || '').split(',');
    return list.indexOf(date) >= 0;
  }
  function markNofill(date) {
    var cur = $persistentStore.read(nofillKey()) || '';
    if (cur.indexOf(date) < 0) $persistentStore.write(cur ? cur + ',' + date : date, nofillKey());
  }
  // Video lottery (scene=2): lotteryGiftList gives today's remaining
  // chances (3/day, resets 00:00). Per draw: scan mark=0 -> scan mark=1
  // -> lotteryGetGift, back-to-back (a 5s gap was verified live on
  // 2026-12-06; a 0s gap was verified the same day on the ad-task scan
  // pair, same endpoint family). Any draw failure stops the loop and is
  // reported, so a server rule change shows up in the summary instead
  // of silently burning chances.
  function delayNext(fn) {
    // No artificial delay: a 2026-12-06 live probe replayed the ad-task
    // scan pair back-to-back (0s gap) and the browse still counted
    // (finished 2->3), so mark=0 -> mark=1 needs no wait — requests are
    // spaced only by network round-trips, like the rest of this script.
    // The lottery (scene=2) uses the same gap on the same endpoint
    // family; its fail-stop reporting covers the inference.
    fn();
  }
  function doLottery(left, doneAll) {
    if (left <= 0) { doneAll(); return; }
    get(LOTTERY_SCAN0_URL, function () {
      delayNext(function () {
        get(LOTTERY_SCAN1_URL, function () {
          get(LOTTERY_DRAW_URL, function (res) {
            if (res && res.code === 0 && res.lotteryGift) {
              var name = res.lotteryGift.giftName || '未知奖品';
              lotteryWins.push(name);
              $notification.post('QQ阅读自动领奖', '视频抽奖: ' + name, '剩余 ' + (res.chanceCount != null ? res.chanceCount : '?') + ' 次');
              doLottery(left - 1, doneAll);
            } else {
              lotteryMsg = '抽奖失败 code=' + (res ? res.code : 'null');
              $notification.post('QQ阅读自动领奖', '视频抽奖失败', lotteryMsg);
              doneAll();
            }
          });
        });
      });
    });
  }
  function startLottery(doneAll) {
    get(LOTTERY_LIST_URL, function (res) {
      var cc = (res && res.code === 0 && res.data) ? (res.data.chanceCount || 0) : 0;
      if (!cc) { doneAll(); return; }
      doLottery(cc, doneAll);
    });
  }
  // Ad browsing task (免费领好礼): giftList taskInfo counts browses
  // (all=4 per round). Each browse: scan?mark=0 -> scan?mark=1.
  // At userStatus=1 exactly one gift is claimable; claiming resets
  // taskInfo to 0, so rounds repeat. Only 赠币 and 体验会员 are ever
  // claimed (Yan, 2026-12-06), priority 赠币 > 1天体验会员 > 体验会员
  // (30分钟), among gifts with userGiftStatus=1 only; if neither is
  // claimable the round is left unclaimed, and browsing stops once
  // both are capped (status 3/4). A browse cap guards against the
  // server not counting (loop would otherwise run into the timeout).
  function adBrowse(left, next) {
    if (left <= 0) { next(); return; }
    if (adBrowses >= AD_MAX_BROWSES) {
      adMsg = '看广告进度未推进';
      $notification.post('QQ阅读自动领奖', '看广告已停', adMsg);
      next();
      return;
    }
    adBrowses++;
    get(AD_SCAN0_URL, function () {
      delayNext(function () {
        get(AD_SCAN1_URL, function () { adBrowse(left - 1, next); });
      });
    });
  }
  function pickAdGift(gifts) {
    var prio = ['赠币', '1天体验会员', '体验会员'];
    var claimable = [];
    for (var i = 0; i < gifts.length; i++) {
      if (gifts[i].userGiftStatus === 1) claimable.push(gifts[i]);
    }
    for (var p = 0; p < prio.length; p++) {
      for (var c = 0; c < claimable.length; c++) {
        if ((claimable[c].giftName || '').indexOf(prio[p]) >= 0) return claimable[c];
      }
    }
    return null;
  }
  function adRound(roundsLeft, doneAll) {
    if (roundsLeft <= 0) { doneAll(); return; }
    get(AD_LIST_URL, function (res) {
      if (!res || res.code !== 0 || !res.data) { doneAll(); return; }
      var ti = res.data.taskInfo || {};
      if (ti.userStatus === 1) {
        var g = pickAdGift(res.data.giftList || []);
        if (!g) { doneAll(); return; }
        get(AD_GETGIFT_URL + g.giftId, function (gr) {
          if (gr && gr.code === 0) {
            adWins.push(g.giftName);
            $notification.post('QQ阅读自动领奖', '看广告礼物: ' + g.giftName, '本轮已领');
            adRound(roundsLeft - 1, doneAll);
          } else {
            adMsg = '看广告领取失败 code=' + (gr ? gr.code : 'null');
            $notification.post('QQ阅读自动领奖', '看广告领取失败', adMsg);
            doneAll();
          }
        });
        return;
      }
      var earnable = false;
      var gl = res.data.giftList || [];
      for (var e = 0; e < gl.length; e++) {
        var nm = gl[e].giftName || '';
        if ((nm.indexOf('赠币') >= 0 || nm.indexOf('体验会员') >= 0) && (gl[e].userGiftStatus === 0 || gl[e].userGiftStatus === 1)) earnable = true;
      }
      if (!earnable) { doneAll(); return; }
      var need = (ti.all || 4) - (ti.finished || 0);
      if (need <= 0) { doneAll(); return; }
      adBrowse(need, function () { adRound(roundsLeft, doneAll); });
    });
  }
  function startAdTask(doneAll) { adRound(AD_MAX_ROUNDS, doneAll); }
  function afterLottery() { startAdTask(afterAd); }
  // Limited-time task (限时任务领赠币): scanThreeVideo responses carry
  // the full state {currentRound, totalRound, finished, total,
  // rewardGranted}. mark=0 returns state without incrementing, so it
  // doubles as the probe: task absent/finished -> exit silently.
  // Per video: mark=0 -> mark=1 (back-to-back; 0s gap verified live
  // 2026-12-06). The final mark=1 of a round grants automatically.
  function threeRound(round, doneAll) {
    if (threePairs >= THREE_MAX_PAIRS) { doneAll(); return; }
    get(THREE_URL + 'mark=0&currentRound=' + round, function (res) {
      if (!res || res.code !== 0 || !res.data) { doneAll(); return; }
      var st = res.data;
      if (st.rewardGranted || (st.finished || 0) >= (st.total || 3)) {
        if (round < (st.totalRound || round)) { threeRound(round + 1, doneAll); return; }
        doneAll();
        return;
      }
      threePairs++;
      get(THREE_URL + 'mark=1&currentRound=' + round, function (res2) {
        if (!res2 || res2.code !== 0 || !res2.data) { doneAll(); return; }
        var s2 = res2.data;
        if (s2.rewardGranted) {
          threeText = '限时任务:' + (s2.subTitle || '奖励已发放');
          $notification.post('QQ阅读自动领奖', '限时任务完成', threeText);
          if (round < (s2.totalRound || round)) { threeRound(round + 1, doneAll); return; }
          doneAll();
          return;
        }
        if ((s2.finished || 0) <= (st.finished || 0)) {
          threeText = '限时任务进度未推进';
          $notification.post('QQ阅读自动领奖', '限时任务已停', threeText);
          doneAll();
          return;
        }
        threeRound(round, doneAll);
      });
    });
  }
  function startThree(doneAll) { threeRound(1, doneAll); }
  function afterAd() { startThree(finish); }
  function finish() {
    get(INIT_URL, function (init2) {
      var after = (init2 && init2.data) ? init2.data.receive : receiveBefore;
      $persistentStore.write('0', lockKey);
      var lotteryText = lotteryWins.length ? ('抽奖' + lotteryWins.join('+')) : lotteryMsg;
      var adText = adWins.length ? ('看广告' + adWins.join('+')) : adMsg;
      var changed = (ok > 0) || (ctnOk > 0) || (fillMsg.indexOf('code=0') >= 0) || !!lotteryText || !!adText || !!threeText;
      if (changed) {
        $notification.post(
          'QQ阅读自动领奖',
          '完成: 领奖成功' + ok + '个, 失败' + fail + '个',
          '今日已获 ' + receiveBefore + ' -> ' + after + '; ' + fillMsg + '; 看视频+' + (ctnOk * 5) + (lotteryText ? '; ' + lotteryText : '') + (adText ? '; ' + adText : '') + (threeText ? '; ' + threeText : '')
        );
      }
      $done({});
    });
  }
  function doCtn(n) {
    if (n >= 4) { startLottery(afterLottery); return; }
    get(GET_CTN_URL, function (ctn) {
      if (!ctn || ctn.code !== 0) { startLottery(afterLottery); return; }
      var cd = ctn.data || {};
      var week = cd.week || [];
      var past = [];
      for (var p = 0; p < week.length; p++) {
        if (week[p].date <= (cd.curDate || '')) past.push(week[p]);
      }
      var allDone = past.length > 0;
      for (var q = 0; q < past.length; q++) { if (past[q].state !== 1) allDone = false; }
      if (allDone) { startLottery(afterLottery); return; }
      get(RECEIVE_CTN_URL, function (rr) {
        if (!rr || rr.code !== 0) { startLottery(afterLottery); return; }
        ctnOk++;
        $notification.post('QQ阅读自动领奖', '看视频 +' + (ctnOk * 5) + ' (' + ctnOk + '/4)', '');
        doCtn(n + 1);
      });
    });
  }
  function doFillCheck(initData, next) {
    var today = todayStr();
    var missed = [];
    var weeks = initData.weekVos || [];
    for (var w = 0; w < weeks.length; w++) {
      var list = weeks[w].dateVoList || [];
      for (var d = 0; d < list.length; d++) {
        if (list[d].state === 0 && list[d].date < today) missed.push(list[d].date);
      }
    }
    missed = missed.filter(function (d) { return !isNofill(d); });
    if (!missed.length) { next(); return; }
    missed.sort();
    var target = missed[missed.length - 1];
    get(FILLCHECK_URL + target + '&signType=2', function (fr) {
      fillMsg = '补签' + target + ' code=' + (fr ? fr.code : 'null');
      if (!fr || fr.code !== 0) markNofill(target);
      $notification.post('QQ阅读自动领奖', '补签' + target + ' 完成', fillMsg);
      next();
    });
  }
  function doGift(todo, idx) {
    if (idx >= todo.length) {
      get(INIT_URL, function (init) {
        if (init && init.code === 0) {
          doFillCheck(init.data || {}, function () { doCtn(0); });
        } else { doCtn(0); }
      });
      return;
    }
    var gid = todo[idx].giftId;
    var scans = 0;
    function scanOnce() {
      if (scans >= 3) {
        get('https://ih5.reader.qq.com/api/comAds/getGift?giftId=' + gid + '&scene=1', function (res) {
          if (res && (res.code === 0 || res.code === -5)) { ok++; $notification.post('QQ阅读自动领奖', '已领第 ' + (idx + 1) + ' 个 (' + ok + '/' + todo.length + ')', 'code=' + res.code); }
          else { fail++; $notification.post('QQ阅读自动领奖', '第 ' + (idx + 1) + ' 个失败', 'code=' + (res ? res.code : 'null')); }
          doGift(todo, idx + 1);
        });
        return;
      }
      get(SCAN_URL, function () {
        scans++;
        scanOnce();
      });
    }
    scanOnce();
  }

  if (deduped) { $done({}); } else {
  get(INIT_URL, function (init) {
    if (!init || init.code !== 0) {
      $notification.post('QQ阅读自动领奖', 'init 失败', 'Cookie 可能过期了');
      $done({});
      return;
    }
    var data = init.data || {};
    receiveBefore = data.receive;
    var gifts = ((data.multiVideoRewardVo || {}).giftInfoList) || [];
    var todo = [];
    for (var i = 0; i < gifts.length; i++) {
      if (!gifts[i].received) todo.push(gifts[i]);
    }
    // Guard: if nothing to claim, check fill/ctn quickly and exit silently.
    var missed0 = [];
    var weeks0 = (data.weekVos || []);
    for (var w0 = 0; w0 < weeks0.length; w0++) {
      var list0 = weeks0[w0].dateVoList || [];
      for (var d0 = 0; d0 < list0.length; d0++) {
        if (list0[d0].state === 0 && list0[d0].date < todayStr() && !isNofill(list0[d0].date)) missed0.push(list0[d0].date);
      }
    }
    if (todo.length === 0 && missed0.length === 0) {
      get(GET_CTN_URL, function (ctn0) {
        var needCtn = false;
        if (ctn0 && ctn0.code === 0) {
          var cd0 = ctn0.data || {};
          var week0 = cd0.week || [];
          for (var q0 = 0; q0 < week0.length; q0++) {
            if (week0[q0].date <= (cd0.curDate || '') && week0[q0].state !== 1) needCtn = true;
          }
        }
        if (!needCtn) { startLottery(afterLottery); return; }
        doGift(todo, 0);
      });
      return;
    }
    if (todo.length > 0) $notification.post('QQ阅读自动领奖', '开始领奖', '未领 ' + todo.length + ' 个，开始逐个领');
    doGift(todo, 0);
  });
}
  }
