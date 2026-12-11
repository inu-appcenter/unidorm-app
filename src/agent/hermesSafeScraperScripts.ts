import type { ErpActionOptions } from '@inu-appcenter/inu-action-core';

/**
 * React Native Hermes(.hbc) 환경에서는 Function.prototype.toString()이
 * `function () { [bytecode] }`를 반환하므로, WebView에 주입하는 스크립트는
 * 반드시 fn.toString()이 아닌 순수 문자열 리터럴로 생성해야 합니다.
 */

export const HERMES_SAFE_SESSION_CAPTURE_SCRIPT = `(function() {
  var win = window;
  if (win.__erpMetadataHooked) return;
  win.__erpMetadataHooked = true;
  var meta = {};
  win.__erpMetadata = meta;
  var origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function(body) {
    if (typeof body === 'string' && body.indexOf('WMONID=') >= 0) {
      body.split('Dataset:')[0].split(String.fromCharCode(30)).forEach(function(part) {
        var i = part.indexOf('=');
        if (i > 0) {
          meta[part.slice(0, i)] = part.slice(i + 1);
        }
      });
    }
    return origSend.apply(this, arguments);
  };
})(); true;`;

export function buildHermesSafeLoginScript(studentId: string, password: string): string {
  const safeId = JSON.stringify(studentId);
  const safePw = JSON.stringify(password);

  return `(function(studentId, password) {
  var win = window;
  win.alert = function(msg) {
    var text = String(msg == null ? '' : msg);
    win.__unidormPortalLastAlert = text;
    if (win.ReactNativeWebView && typeof win.ReactNativeWebView.postMessage === 'function') {
      win.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ALERT', message: text }));
    }
  };
  var submitted = false;
  var checkLogin = function() {
    var idInput = document.getElementById('id') || document.querySelector('input[name="userIdI"]');
    var pwInput = document.getElementById('pw') || document.querySelector('input[name="passwordI"]');
    if (idInput && pwInput) {
      idInput.value = studentId;
      pwInput.value = password;
      submitted = true;
      setTimeout(function() {
        if (typeof win.enviewLogin === 'function') {
          win.enviewLogin();
        } else {
          var form = document.getElementById('LoginForm');
          if (form) form.submit();
        }
      }, 400);
    }
  };
  if (document.readyState === 'complete' || document.readyState === 'interactive') {
    checkLogin();
  } else {
    window.addEventListener('DOMContentLoaded', checkLogin);
  }
  return { submitted: submitted };
})(${safeId}, ${safePw}); true;`;
}

export const HERMES_SAFE_PORTAL_READY_SCRIPT = `(function() {
  var sid = typeof window.temp_user_id === 'string' ? window.temp_user_id : '';
  if (window.ReactNativeWebView && typeof window.ReactNativeWebView.postMessage === 'function') {
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'PORTAL_READY', studentId: sid }));
  }
})(); true;`;

/**
 * 학생 한 명이 학교 ERP에 동시에 보내는 조회 요청 수.
 * 앞 요청의 응답이 오면 바로 다음 요청을 보내므로, 학교 서버가 느리면 그만큼 천천히 보낸다.
 * 사생증 발급 시간이 크게 늘면 2까지만 올린다.
 */
export const ERP_MAX_CONCURRENCY = 1;
/** ERP 요청 하나를 기다리는 최대 시간. 넘으면 학교 서버가 힘든 것으로 보고 남은 요청을 멈춘다. */
export const ERP_REQUEST_TIMEOUT_MS = 10_000;
export const ERP_STOPPED_MESSAGE =
  '학교 서버 응답이 원활하지 않아 조회를 멈췄어요. 잠시 후 다시 시도해 주세요.';

export function buildHermesSafeErpQueryScript(params: {
  actionId: string;
  studentId: string;
  target?: ErpActionOptions['target'];
}): string {
  const serializedParams = JSON.stringify(params);

  return `(function() {
  var ERP_MAX_CONCURRENCY = ${ERP_MAX_CONCURRENCY};
  var ERP_REQUEST_TIMEOUT_MS = ${ERP_REQUEST_TIMEOUT_MS};
  var ERP_STOPPED_MESSAGE = ${JSON.stringify(ERP_STOPPED_MESSAGE)};

  async function executeErpQueryInPage(params) {
    var erpStartedAt = Date.now();
    var timingRequests = [];

    // 학교 서버가 힘들거나 세션이 끊겼다는 신호: 응답 없음(시간 초과·네트워크), 5xx,
    // 401·403, 데이터 대신 로그인 화면(HTML)이 돌아온 경우. 정상적인 "데이터 없음"은 해당하지 않는다.
    var detectStopReason = function(res) {
      if (!res || res.status === 0) return res && res.aborted ? 'timeout' : 'network';
      if (res.status >= 500 || res.status === 401 || res.status === 403) return 'http_' + res.status;
      var head = String(res.text || '').slice(0, 300).toLowerCase();
      if (head.indexOf('ssv') !== 0 && (head.indexOf('<html') >= 0 || head.indexOf('<!doctype') >= 0)) return 'session';
      return '';
    };

    var timedRequest = function(key, url, options) {
      var startedAt = Date.now();
      var opts = Object.assign({}, options);
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timer = null;
      if (controller) {
        opts.signal = controller.signal;
        timer = setTimeout(function() { controller.abort(); }, ERP_REQUEST_TIMEOUT_MS);
      }
      return fetch(url, opts)
        .then(function(r) {
          return r.text().then(function(t) { return { status: r.status, text: t }; });
        })
        .catch(function(err) {
          return { status: 0, text: '', aborted: !!(err && err.name === 'AbortError') };
        })
        .then(function(res) {
          if (timer) clearTimeout(timer);
          timingRequests.push({ key: key, ms: Date.now() - startedAt, status: res.status });
          return res;
        });
    };

    // 요청을 한꺼번에 보내지 않고, 최대 ERP_MAX_CONCURRENCY개만 걸어 둔 채 앞 응답이 오면 다음 것을 보낸다.
    // 멈춤 신호가 오면 남은 요청은 보내지 않는다.
    var runErpRequests = async function(items) {
      var results = {};
      var stopReason = '';
      var nextIndex = 0;
      var worker = async function() {
        while (!stopReason && nextIndex < items.length) {
          var item = items[nextIndex];
          nextIndex += 1;
          var res = await timedRequest(item.key, item.url, item.options);
          var reason = detectStopReason(res);
          if (reason) {
            stopReason = item.key + ':' + reason;
          } else {
            results[item.key] = res.text;
          }
        }
      };
      var workers = [];
      for (var w = 0; w < Math.max(1, ERP_MAX_CONCURRENCY); w += 1) workers.push(worker());
      await Promise.all(workers);
      var skipped = [];
      items.forEach(function(item) {
        if (!Object.prototype.hasOwnProperty.call(results, item.key)) {
          skipped.push(item.key);
          results[item.key] = '';
        }
      });
      return {
        results: results,
        stopReason: stopReason,
        skipped: skipped,
        firstFailed: items.length > 0 && skipped.indexOf(items[0].key) >= 0
      };
    };

    var buildTimings = function(run) {
      var timings = { erpTotalMs: Date.now() - erpStartedAt, requests: timingRequests };
      if (run && run.stopReason) {
        timings.stoppedEarly = run.stopReason;
        timings.skipped = run.skipped;
      }
      return timings;
    };

    try {
      var win = window;
      var metadata = win.__erpMetadata || {};
      var wmonid = metadata.WMONID || '';
      try {
        var m = document.cookie.match(/WMONID=([^;]+)/);
        if (m) wmonid = m[1];
      } catch (e) {}
      if (!wmonid && typeof win.WMONID === 'string') wmonid = win.WMONID;
      if (!wmonid && typeof win.wmonid === 'string') wmonid = win.wmonid;
      try {
        if (!wmonid) {
          wmonid = sessionStorage.getItem('WMONID') || localStorage.getItem('WMONID') || '';
        }
      } catch (e) {}
      if (!wmonid) wmonid = 'wmon_mobile';

      var RS = String.fromCharCode(30);
      var US = String.fromCharCode(31);
      var NULL = String.fromCharCode(3);
      var buildBaseHeader = function() {
        var header = 'SSV:utf-8' + RS + 'WMONID=' + wmonid + RS + '_ba_exist=' + (metadata._ba_exist || 'true') + RS + 'login_domain=' + (metadata.login_domain || 'inu.ac.kr') + RS + 'requestTimeStr=' + Date.now() + RS;
        ['_clck', '_clsk'].forEach(function(key) {
          if (metadata[key]) header += key + '=' + metadata[key] + RS;
        });
        return header;
      };

      var base = buildBaseHeader();
      var actionId = params.actionId || 'PORTAL_GET_ACADEMIC_RECORD';
      var target = params.target || {};
      var studentId = params.studentId || '';

      if (
        actionId === 'PORTAL_GET_STUDENT_TIMETABLE' ||
        actionId === 'PORTAL_GET_GRADE_REPORT' ||
        actionId === 'PORTAL_GET_FULL_ACADEMIC_RECORD' ||
        (target && typeof target.url === 'string' && (target.url.indexOf('findStdSukangAplyList') >= 0 || target.url.indexOf('findTlsnAplyDetaCtntList') >= 0))
      ) {
        var menuId = 'M002043';
        var pgmId = 'P001878';
        try {
          await fetch('/com/PermCtr/findMenuGrdOne.do?menuId=' + menuId + '&pgmId=' + pgmId, {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'text/plain; charset=UTF-8',
              REQFOUNDATAION: 'nexacro'
            },
            body: base + 'menuId=' + menuId + RS
          });
        } catch (e) {}

        var now = new Date();
        var targetData = target.data || {};
        var targetParams = target.params || {};
        var currentYy = String(targetData.yy || targetParams.yy || target.yy || now.getFullYear());
        var currentMonth = now.getMonth() + 1;
        var defaultTm = currentMonth >= 2 && currentMonth <= 6 ? '10' : currentMonth >= 8 && currentMonth <= 12 ? '20' : currentMonth === 7 ? '30' : '40';
        var currentTmGbn = String(targetData.tmGbn || targetParams.tmGbn || target.tmGbn || defaultTm);

        if (Array.isArray(target.batchRequests) && target.batchRequests.length > 0) {
          var targetMenuId = String(targetParams.menuId || 'M001035');
          var targetPgmId = String(targetParams.pgmId || 'P000886');
          try {
            await fetch('/com/PermCtr/findMenuGrdOne.do?menuId=' + targetMenuId + '&pgmId=' + targetPgmId, {
              method: 'POST',
              credentials: 'include',
              headers: {
                'Content-Type': 'text/plain; charset=UTF-8',
                REQFOUNDATAION: 'nexacro'
              },
              body: base + 'menuId=' + targetMenuId + RS
            });
          } catch (e) {}

          // 웹이 보낸 순서(화면에 꼭 필요한 것부터)대로 보낸다.
          var batchRun = await runErpRequests(target.batchRequests.map(function(item) {
            var reqUrl = item.url;
            var itemMenuId = item.menuId || targetMenuId;
            var itemPgmId = item.pgmId || targetPgmId;
            if (reqUrl.indexOf('?') < 0 && itemMenuId) {
              reqUrl += '?menuId=' + itemMenuId + '&pgmId=' + itemPgmId;
            }
            return {
              key: item.key,
              url: reqUrl,
              options: {
                method: item.method || 'POST',
                credentials: 'include',
                headers: {
                  'Content-Type': 'text/plain; charset=UTF-8',
                  REQFOUNDATAION: 'nexacro'
                },
                body: base + (item.body || '')
              }
            };
          }));
          if (batchRun.firstFailed) {
            return { ok: false, message: ERP_STOPPED_MESSAGE };
          }
          var resultMap = batchRun.results;
          return {
            ok: true,
            data: JSON.stringify(
              Object.assign(
                {
                  actionId: actionId,
                  yy: currentYy,
                  tmGbn: currentTmGbn,
                  ssv: resultMap.mainInfo || resultMap.timetableSsv || resultMap.ssv || ''
                },
                resultMap,
                { timings: buildTimings(batchRun) }
              )
            )
          };
        }

        var bodyCond = 'Dataset:DS_COND' + RS + '_RowType_' + US + 'stuno' + US + 'korNm' + US + 'gbn' + US + 'colgGrscCd' + US + 'colgCd' + US + 'earnMintStom' + RS + 'N' + US + studentId + US + NULL + US + NULL + US + NULL + US + NULL + US + '1' + RS;
        var bodyCond02 = 'Dataset:DS_COND02' + RS + '_RowType_' + US + 'stuno' + US + 'yy' + US + 'tmGbn' + RS + 'N' + US + studentId + US + currentYy + US + currentTmGbn + RS;
        var bodyCond02All = 'Dataset:DS_COND02' + RS + '_RowType_' + US + 'stuno' + US + 'yy' + US + 'tmGbn' + RS + 'N' + US + studentId + US + US + RS;
        var postOpts = function(body2) {
          return {
            method: 'POST',
            credentials: 'include',
            headers: {
              'Content-Type': 'text/plain; charset=UTF-8',
              REQFOUNDATAION: 'nexacro'
            },
            body: base + body2
          };
        };

        var tsimUrl = function(path) {
          return '/uni/sreg/TsimCtr/' + path + '?menuId=' + menuId + '&pgmId=' + pgmId;
        };
        var reportRun = await runErpRequests([
          { key: 'timetable', url: tsimUrl('findTlsnAplyDetaCtntList.do'), options: postOpts(bodyCond02) },
          { key: 'semesterGrades', url: tsimUrl('findTmClsfMrksList.do'), options: postOpts(bodyCond) },
          { key: 'courseGrades', url: tsimUrl('findScClsfMrksList.do'), options: postOpts(bodyCond02All) },
          { key: 'creditSummary', url: tsimUrl('findCptnGbnClsfMrksOne.do'), options: postOpts(bodyCond) },
          { key: 'semesterCount', url: tsimUrl('findTmCntOne.do'), options: postOpts(bodyCond) },
          { key: 'scholarship', url: tsimUrl('findScalCtntList.do'), options: postOpts(bodyCond) },
          { key: 'graduation', url: tsimUrl('findSustGrdtCtntList.do'), options: postOpts(bodyCond) }
        ]);
        if (reportRun.firstFailed) {
          return { ok: false, message: ERP_STOPPED_MESSAGE };
        }
        var textTimetable = reportRun.results.timetable;
        var textTmMrks = reportRun.results.semesterGrades;
        var textScMrks = reportRun.results.courseGrades;
        var textCptn = reportRun.results.creditSummary;
        var textTmCnt = reportRun.results.semesterCount;
        var textScal = reportRun.results.scholarship;
        var textGrdt = reportRun.results.graduation;

        return {
          ok: true,
          data: JSON.stringify({
            actionId: actionId,
            ssv: textTimetable,
            timetableSsv: textTimetable,
            semesterGradesSsv: textTmMrks,
            courseGradesSsv: textScMrks,
            creditSummarySsv: textCptn,
            semesterCountSsv: textTmCnt,
            scholarshipSsv: textScal,
            graduationSsv: textGrdt,
            yy: currentYy,
            tmGbn: currentTmGbn,
            timings: buildTimings(reportRun)
          })
        };
      }

      try {
        await fetch('/com/PermCtr/findMenuGrdOne.do?menuId=M002043&pgmId=P001878', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'text/plain; charset=UTF-8',
            REQFOUNDATAION: 'nexacro'
          },
          body: 'SSV:utf-8' + RS + 'WMONID=' + wmonid + RS + '_ba_exist=true' + RS + 'login_domain=inu.ac.kr' + RS + 'menuId=M002043' + RS
        });
      } catch (e) {}

      var body = 'SSV:utf-8' + RS + 'WMONID=' + wmonid + RS + '_ba_exist=true' + RS + 'login_domain=inu.ac.kr' + RS + 'Dataset:DS_COND' + RS + '_RowType_' + US + 'stuno' + US + 'korNm' + US + 'gbn' + US + 'colgGrscCd' + US + 'colgCd' + US + 'earnMintStom' + RS + 'U' + US + studentId + US + NULL + US + NULL + US + NULL + US + NULL + US + '1' + RS + 'O' + US + NULL + US + NULL + US + NULL + US + NULL + US + NULL + US + '1' + RS;
      var res = await fetch('/uni/sreg/TsimCtr/findBaseSchregInfoOne.do?menuId=M002043&pgmId=P001878', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'text/plain; charset=UTF-8',
          REQFOUNDATAION: 'nexacro'
        },
        body: body
      });
      var text = await res.text();
      if (!res.ok) throw new Error('ERP 학적 조회 HTTP 오류');

      var codeBase = buildBaseHeader();
      var codeRequest = async function(path, reqBody) {
        var response = await fetch(path + '?menuId=M002043&pgmId=P001878', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'text/plain; charset=UTF-8',
            REQFOUNDATAION: 'nexacro'
          },
          body: reqBody
        });
        if (!response.ok) throw new Error('ERP 코드 조회 실패');
        return response.text();
      };

      var commonCodes = '';
      var departments = {};
      try {
        commonCodes = await codeRequest(
          '/com/CodeCtr/findCodeComboList.do',
          codeBase + 'rpstCd=A0013|CA001|UB026|UB006|UB007|UB008|UB001|UB002|UB003|UB004|UB010' + RS + 'useYn=1|1|1|1|1|1|1|1|1|1|1' + RS + 'textMode=N|N|N|N|N|N|N|N|N|N|N' + RS + 'dataSet=DS_GEN_GBN|DS_NAT_GBN|DS_HY_SEQ_GBN|DS_CORS_GBN|DS_SCHREG_ST_GBN|DS_SCHREG_MOD_GBN|DS_ENTR_GBN|DS_ENTR_CLSF_GBN|DS_CAPA_IO_GBN|DS_SKIL_STD_GBN|DS_MIL_FINISH_GBN' + RS
        );
      } catch (e) {}

      try {
        var xml = new DOMParser().parseFromString(
          await codeRequest('/uni/sreg/BaimCtr/findDeptCdList1.do', codeBase),
          'text/xml'
        );
        Array.from(xml.getElementsByTagName('Row')).forEach(function(row) {
          var code = row.querySelector('Col[id="deptCd"]');
          var name = row.querySelector('Col[id="deptNm"]');
          if (code && name && code.textContent && name.textContent) {
            departments[code.textContent.trim()] = name.textContent.trim();
          }
        });
      } catch (e) {}

      return {
        ok: true,
        data: JSON.stringify({
          actionId: actionId,
          ssv: text,
          commonCodes: commonCodes,
          departments: departments,
          timings: buildTimings(null)
        })
      };
    } catch (err) {
      var message = err instanceof Error ? err.message : String(err || 'ERP 조회 중 오류 발생');
      return { ok: false, message: message };
    }
  }

  Promise.resolve(executeErpQueryInPage(${serializedParams}))
    .then(function(res) {
      if (res && res.ok) {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ACADEMIC_RESULT', data: res.data }));
      } else {
        window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ERROR', message: (res && res.message) || 'ERP 조회 중 오류 발생' }));
      }
    })
    .catch(function(err) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ERROR', message: (err && err.message) || String(err) }));
    });
})(); true;`;
}
