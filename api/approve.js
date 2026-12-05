const { admin, db } = require('./_lib/firebase');
const { getPayment, approvePayment, cancelPayment, errBody } = require('./_lib/pi');



// رفض الدفعة + إلغاؤها عند Pi حتى لا تبقى «معلّقة» وتمنع المستخدم من أي شراء لاحق.
// استثناء: لو وُجدت للدفعة معاملة على البلوكتشين (الأموال تحركت) لا نلغيها، بل نسجّلها للمراجعة اليدوية.
async function rejectPayment(res, paymentId, payment, message) {
    const txid = payment.transaction && payment.transaction.txid;
    if (txid) {
        try {
            await db.collection('paymentIssues').doc(paymentId).set({
                paymentId,
                userUid: payment.user_uid || null,
                amount: typeof payment.amount === 'number' ? payment.amount : null,
                txid,
                reason: message,
                stage: 'approve_rejected_with_tx',
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            }, { merge: true });
        } catch (e) {
            console.error('[approve] failed to record payment issue', paymentId, e.message);
        }
        return res.status(400).json({ error: message });
    }
    let cancelled = false;
    try {
        await cancelPayment(paymentId);
        cancelled = true;
        console.log('🧹 [approve] cancelled rejected payment', paymentId, '-', message);
    } catch (e) {
        console.error('❌ [approve] cancel failed', paymentId, errBody(e));
    }
    return res.status(400).json({ error: message, cancelled });
}

module.exports = async (req, res) => {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });


    const { paymentId } = req.body || {};
    if (!paymentId) return res.status(400).json({ error: 'paymentId required' });


    try {
        // 1) جلب الدفعة من Pi (المصدر الموثوق)
        const payment = await getPayment(paymentId);


        if (payment.status?.developer_approved) {
            return res.status(200).json({ ok: true, alreadyApproved: true });
        }
        if (payment.status?.cancelled || payment.status?.user_cancelled) {
            return res.status(400).json({ error: 'Payment cancelled' });
        }


        // 2) التحقق من المنتج — لا نثق إلا بـ productId من metadata
        const productId = payment.metadata?.productId;
        if (!productId) return rejectPayment(res, paymentId, payment, 'productId missing in metadata');


        const snap = await db.collection('products').doc(productId).get();
        if (!snap.exists) return rejectPayment(res, paymentId, payment, 'Product not found');
        const product = snap.data();


        // إضافة التحقق من رسوم المنصة
        if (payment.amount <= 0.1) {
            return rejectPayment(res, paymentId, payment, 'Amount must exceed platform fee');
        }


        // إضافة التحقق من المخزون
        if (typeof product.quantity === 'number' && product.quantity <= 0) {
            return rejectPayment(res, paymentId, payment, 'Out of stock');
        }


        if (product.status && product.status !== 'available') {
            return rejectPayment(res, paymentId, payment, 'Product not available');
        }
        if (typeof product.price !== 'number' || Math.abs(product.price - payment.amount) > 0.0000001) {
            console.error(`[approve] PRICE MISMATCH ${paymentId}: paid=${payment.amount} expected=${product.price}`);
            return rejectPayment(res, paymentId, payment, 'Amount does not match product price');
        }


        // بدل: if (product.sellerUid && product.sellerUid === payment.user_uid)
        const q = await db.collection('users').where('piUid', '==', payment.user_uid).limit(1).get();
        const buyerUsername = q.empty ? null : q.docs[0].id;
        console.log(`[approve] payment.user_uid=${payment.user_uid} → buyer=${buyerUsername} | metadata.buyer=${payment.metadata?.buyerUsername}`);
        if (buyerUsername && buyerUsername === product.ownerUid) {
            return rejectPayment(res, paymentId, payment, 'Cannot buy your own product');
        }


        // 3) كل شيء سليم → الموافقة
        const data = await approvePayment(paymentId);
        console.log('✅ [approve]', paymentId);
        return res.status(200).json(data);


    } catch (e) {
        console.error('❌ [approve]', paymentId, errBody(e));
        return res.status(e.response?.status >= 500 ? 502 : 400).json({ error: errBody(e) });
    }
};
