// ===== تهيئة Pi SDK والمصادقة ===== 
// ================= Pi SDK =================
let piReady = false;
initializePiSDK();


function initializePiSDK(attemptsLeft) {
    if (attemptsLeft === undefined) attemptsLeft = 30;
    try {
        if (typeof Pi !== 'undefined') { Pi.init({ version: "2.0", sandbox: false }); piReady = true; return; }
    } catch (error) { console.error("Pi SDK Error:", error.message); }
    if (attemptsLeft > 0) setTimeout(() => initializePiSDK(attemptsLeft - 1), 500);
}


// الأذونات المطلوبة عند الدخول العادي.
// wallet_address نطلبه فقط من زر «ربط المحفظة»، لأن Pi لا يرجّع العنوان في الدخول العادي.
const LOGIN_SCOPES = ['username', 'payments'];

// منع تكرار Pi.authenticate: لو فيه طلب شغال نرجّع نفس الوعد بدل ما نفتح طلب تاني
// (الطلبات المتزامنة كانت سبب «الزر لا يستجيب من أول ضغطة»).
let piAuthInFlight = null;
function authenticateOnce() {
    if (piAuthInFlight) return piAuthInFlight;
    piAuthInFlight = Pi.authenticate(LOGIN_SCOPES, onIncompletePaymentFound)
        .finally(() => { piAuthInFlight = null; });
    return piAuthInFlight;
}

// تسخين دالة /api/auth على Vercel (يقلل «البداية الباردة»): طلب خفيف يرجع 405 ولا يغيّر شيئاً
(function warmUpAuthServer() {
    try {
        if (!localStorage.getItem('arabeka_username')) {
            fetch('/api/auth', { method: 'GET', cache: 'no-store' }).catch(() => {});
        }
    } catch (e) { /* تجاهل */ }
})();


// استكمال دفعة معلّقة: نختار الخطوة الصحيحة حسب حالتها
function onIncompletePaymentFound(payment) {
    const paymentId = payment.identifier;
    const txid = payment.transaction && payment.transaction.txid ? payment.transaction.txid : '';
    const post = (path, body) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });


    const approved = payment.status && payment.status.developer_approved;
    const step = approved ? post('/api/complete', { paymentId, txid }) : post('/api/approve', { paymentId });


    step.then(async res => {
        if (!approved && res.ok && txid) {
            // كانت مدفوعة على البلوكتشين لكن لم تُوافَق → أكملها الآن
            return post('/api/complete', { paymentId, txid });
        }
        if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            console.warn('incomplete payment not recovered:', paymentId, data.error || res.status);
        }
    }).catch(err => console.error('incomplete payment recovery:', err.message));
}


// حفظ عنوان المحفظة بعد منح إذن wallet_address
function saveWalletFromAuth(auth) {
    try {
        const w = auth && auth.user && auth.user.wallet_address;
        if (!w) {
            // Pi لم يُرجع العنوان (الإذن غير ممنوح) — يمكن ربطه من صفحة الحساب
            const scopes = piGrantedScopes(auth);
            console.warn('[wallet] no wallet_address. Pi granted scopes: ' + (scopes.length ? scopes.join(', ') : 'none'));
            return;
        }
        if (!currentUser) return;
        db.collection('users').doc(currentUser).set({ walletAddress: w }, { merge: true })
            .then(() => { if (typeof renderUserWallet === 'function') renderUserWallet(w); })
            .catch(e => console.warn('[wallet] save failed:', e.message));
    } catch (e) { console.warn('[wallet] save error:', e.message); }
}


// قراءة الأذونات التي منحها Pi فعلاً (للتشخيص)
function piGrantedScopes(auth) {
    try {
        const c = auth && auth.user && auth.user.credentials;
        return (c && c.scopes) ? c.scopes : [];
    } catch (e) { return []; }
}


// طلب إذن المحفظة يدوياً (زر «🔗 ربط المحفظة» في صفحة الحساب)
function linkWalletNow() {
    if (typeof Pi === 'undefined' || !piReady) {
        if (typeof walletNotice === 'function') walletNotice('الرجاء فتح التطبيق من متصفح Pi', false);
        return;
    }
    if (typeof walletNotice === 'function') walletNotice('⏳ جارٍ طلب إذن المحفظة...', true);
    Pi.authenticate(['username', 'payments', 'wallet_address'], onIncompletePaymentFound)
        .then(auth => {
            const w = auth && auth.user && auth.user.wallet_address;
            if (!w) {
                const scopes = piGrantedScopes(auth);
                console.warn('[wallet] manual link: no wallet_address.');
                console.warn('[wallet] Pi granted scopes:', scopes.length ? scopes.join(', ') : 'none');
                console.warn('[wallet] user object keys:', auth && auth.user ? Object.keys(auth.user).join(', ') : 'none');
                if (typeof walletNotice === 'function') {
                    walletNotice('لم يُمنح إذن عنوان المحفظة (الأذونات: ' + (scopes.length ? scopes.join(', ') : 'لا شيء') + ') — استخدم «إدخال يدوي»', false);
                }
                return;
            }
            db.collection('users').doc(currentUser).set({ walletAddress: w }, { merge: true })
                .then(() => {
                    if (typeof renderUserWallet === 'function') renderUserWallet(w);
                    if (typeof walletNotice === 'function') walletNotice('✅ تم ربط المحفظة بنجاح', true);
                })
                .catch(e => {
                    console.error('[wallet] manual save failed:', e.message);
                    if (typeof walletNotice === 'function') walletNotice('فشل حفظ المحفظة: ' + e.message, false);
                });
        })
        .catch(e => {
            console.warn('[wallet] manual link failed:', e.message);
            if (typeof walletNotice === 'function') walletNotice('فشل طلب إذن المحفظة: ' + e.message, false);
        });
}
window.linkWalletNow = linkWalletNow;


// ================= المصادقة =================
firebase.auth().onAuthStateChanged(function (user) {
    if (!user) return;
    const savedUsername = localStorage.getItem('arabeka_username');
    if (savedUsername && user.uid !== savedUsername) {
        console.error('Auth mismatch: uid=' + user.uid + ' saved=' + savedUsername + '. Forcing fresh sign-in.');
        firebase.auth().signOut().then(function () {
            localStorage.removeItem('arabeka_username');
            authUid = null; currentUser = null;
            showError('انتهت صلاحية جلستك القديمة، برجاء تسجيل الدخول من جديد.');
        });
        return;
    }
    authUid = user.uid;
    if (savedUsername && !currentUser) {
        loginSuccess(savedUsername);
        const trySilentPiAuth = function (attemptsLeft) {
            if (attemptsLeft === undefined) attemptsLeft = 20;
            if (typeof Pi !== 'undefined' && piReady) {
                
authenticateOnce()
                    .then(saveWalletFromAuth)
                    .catch(e => console.warn("إعادة توثيق صامتة مع Pi فشلت:", e.message));
                return;
            }
            if (attemptsLeft > 0) setTimeout(() => trySilentPiAuth(attemptsLeft - 1), 500);
        };
        trySilentPiAuth();
    }
});


document.getElementById('login-btn').addEventListener('click', handleLogin);


function heroAction() { if (currentUser) switchPage('store'); else handleLogin(); }


let loginInFlight = false;

// حالة «جاري الدخول»: نعطّل الزر ونغيّر نصّه عشان المستخدم يعرف إن الضغطة وصلت
function setLoginBusy(busy, label) {
    loginInFlight = busy;
    const btn = document.getElementById('login-btn');
    if (btn) {
        if (busy) {
            if (btn.dataset.label === undefined) btn.dataset.label = btn.textContent;
            btn.textContent = label || 'جاري تسجيل الدخول…';
            btn.disabled = true;
        } else {
            if (btn.dataset.label !== undefined) { btn.textContent = btn.dataset.label; delete btn.dataset.label; }
            btn.disabled = false;
        }
    }
    const heroText = document.getElementById('hero-btn-text');
    if (heroText) {
        if (busy) {
            if (heroText.dataset.label === undefined) heroText.dataset.label = heroText.innerText;
            heroText.innerText = label || 'جاري الدخول…';
        } else if (heroText.dataset.label !== undefined) {
            if (!currentUser) heroText.innerText = heroText.dataset.label;
            delete heroText.dataset.label;
        }
    }
}

function handleLogin() {
    if (loginInFlight) return; // ضغطة مكررة أثناء الدخول: نتجاهلها
    if (typeof Pi === 'undefined') { showError("الرجاء فتح التطبيق من متصفح Pi"); return; }
    if (!piReady) {
        showError("لسه بيجهز الاتصال بـ Pi، بنحاول تاني تلقائياً...");
        initializePiSDK(10);
        setTimeout(() => { if (piReady && !currentUser) handleLogin(); }, 1600);
        return;
    }

    setLoginBusy(true, 'جاري الاتصال بـ Pi…');

    authenticateOnce()
        .then(auth => {
            setLoginBusy(true, 'جاري تأمين الجلسة…');
            const piUsername = auth.user.username;
            // مهلة 20 ثانية بدل الانتظار للأبد لو الخادم متأخر
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 20000);
            return fetch('/api/auth', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: piUsername, accessToken: auth.accessToken }),
                signal: controller.signal
            })
            .catch(e => {
                if (e && e.name === 'AbortError') throw new Error('انتهت مهلة الاتصال بالخادم، حاول مرة أخرى');
                throw e;
            })
            .finally(() => clearTimeout(timer))
            .then(res => res.json().then(data => ({ ok: res.ok, data })))
            .then(({ ok, data }) => {
                if (!ok || !data.token) throw new Error(data.error || "فشل التوثيق الأمني مع الخادم");
                const username = data.username || piUsername;
                return firebase.auth().signInWithCustomToken(data.token).then(() => username);
            })
            .then(username => {
                localStorage.setItem('arabeka_username', username);
                loginSuccess(username);
                saveWalletFromAuth(auth);
            });
        })
        .catch(error => showError("خطأ تسجيل الدخول: " + error.message))
        .finally(() => setLoginBusy(false));
}


function loginSuccess(username) {
    currentUser = username;
    document.getElementById('login-view').classList.remove('active');
    document.getElementById('main-app').classList.add('active');
    document.getElementById('user-name').childNodes[0].nodeValue = username + ' ';
    document.getElementById('settings-username').innerText = username;
    const heroText = document.getElementById('hero-btn-text');
    if (heroText) heroText.innerText = 'تصفح المتجر';
    cleanupListeners();
    showOnlyMyPosts = false;
    document.getElementById('posts-filter-banner').style.display = 'none';
    loadUserBio();
    loadPosts();
    loadProducts();
    loadProfileStats();
    loadIncomingFriendRequests();
    loadMyOrders();
    initNotifications();
    switchPage('feed');
    if (typeof initSubscription === 'function') initSubscription();
}


function logout() {
    if (!confirm("هل تريد تسجيل الخروج؟")) return;
    cleanupListeners();
    resetNotifications();
    localStorage.removeItem('arabeka_username');
    firebase.auth().signOut().then(() => {
        currentUser = null; authUid = null;
        const heroText = document.getElementById('hero-btn-text');
        if (heroText) heroText.innerText = 'pi sign.in';
        document.getElementById('main-app').classList.remove('active');
        document.getElementById('login-view').classList.add('active');
        switchPage('feed');
    });
}




// ===== تحميل ملفات الترجمة تلقائياً =====
// يضمن عمل الترجمة حتى لو لم تُضف وسوم script في index.html
(function ensureTranslationFiles() {
    function load() {
        if (window.ARABEKA_LANG) return;            // محمّلة بالفعل
        if (window.__i18nLoaderStarted) return;     // التحميل جارٍ
        if (document.querySelector('script[src$="lang.js"]')) return; // وسم موجود
        window.__i18nLoaderStarted = true;
        const s1 = document.createElement('script');
        s1.src = 'lang.js';
        s1.onload = function () {
            const s2 = document.createElement('script');
            s2.src = 'i18n.js';
            document.head.appendChild(s2);
        };
        s1.onerror = function () { console.warn('lang.js failed to load'); };
        document.head.appendChild(s1);
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', load);
    else setTimeout(load, 0);
})();


// ===== رفع القائمة السفلية فوق أزرار التحكم بالجهاز =====
// Pi Browser على أندرويد يرسم الصفحة تحت شريط الأزرار ولا يرجّع safe-area-inset-bottom (= 0)،
// فنقيس القيمة الفعلية؛ لو صفر وكان الجهاز أندرويد نضبط --sys-nav-offset (تستخدمه theme.css).
(function fixBottomNavOffset() {
    try {
        const ANDROID_NAV_OFFSET = 48; // ارتفاع شريط الأزرار الثلاثة تقريباً (px). لو لسه مخبّي زوّد الرقم.
        const probe = document.createElement('div');
        probe.style.cssText = 'position:fixed;left:0;bottom:0;width:0;visibility:hidden;padding-bottom:env(safe-area-inset-bottom, 0px);';
        document.body.appendChild(probe);
        const inset = parseFloat(getComputedStyle(probe).paddingBottom) || 0;
        document.body.removeChild(probe);
        if (inset === 0 && /Android/i.test(navigator.userAgent)) {
            document.documentElement.style.setProperty('--sys-nav-offset', ANDROID_NAV_OFFSET + 'px');
        }
    } catch (e) { /* تجاهل */ }
})();

