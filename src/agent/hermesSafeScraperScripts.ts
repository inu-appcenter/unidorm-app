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

export function buildHermesSafeErpQueryScript(params: {
  actionId: string;
  studentId: string;
  target?: ErpActionOptions['target'];
}): string {
  const serializedParams = JSON.stringify(params);

  return `(function() {
  async function executeErpQueryInPage(params) {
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

          var resultMap = {};
          var fetchPromises = target.batchRequests.map(function(item) {
            var reqBody = base + (item.body || '');
            var reqUrl = item.url;
            var itemMenuId = item.menuId || targetMenuId;
            var itemPgmId = item.pgmId || targetPgmId;
            if (reqUrl.indexOf('?') < 0 && itemMenuId) {
              reqUrl += '?menuId=' + itemMenuId + '&pgmId=' + itemPgmId;
            }
            return fetch(reqUrl, {
              method: item.method || 'POST',
              credentials: 'include',
              headers: {
                'Content-Type': 'text/plain; charset=UTF-8',
                REQFOUNDATAION: 'nexacro'
              },
              body: reqBody
            }).then(function(r) {
              return r.text();
            }).then(function(text2) {
              resultMap[item.key] = text2;
            }).catch(function() {
              resultMap[item.key] = '';
            });
          });
          await Promise.all(fetchPromises);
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
                resultMap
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

        var results = await Promise.all([
          fetch('/uni/sreg/TsimCtr/findTlsnAplyDetaCtntList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond02)).catch(function() { return null; }),
          fetch('/uni/sreg/TsimCtr/findTmClsfMrksList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; }),
          fetch('/uni/sreg/TsimCtr/findScClsfMrksList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond02All)).catch(function() { return null; }),
          fetch('/uni/sreg/TsimCtr/findCptnGbnClsfMrksOne.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; }),
          fetch('/uni/sreg/TsimCtr/findTmCntOne.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; }),
          fetch('/uni/sreg/TsimCtr/findScalCtntList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; }),
          fetch('/uni/sreg/TsimCtr/findSustGrdtCtntList.do?menuId=' + menuId + '&pgmId=' + pgmId, postOpts(bodyCond)).catch(function() { return null; })
        ]);
        var textTimetable = results[0] ? await results[0].text() : '';
        var textTmMrks = results[1] ? await results[1].text() : '';
        var textScMrks = results[2] ? await results[2].text() : '';
        var textCptn = results[3] ? await results[3].text() : '';
        var textTmCnt = results[4] ? await results[4].text() : '';
        var textScal = results[5] ? await results[5].text() : '';
        var textGrdt = results[6] ? await results[6].text() : '';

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
            tmGbn: currentTmGbn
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
          departments: departments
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
