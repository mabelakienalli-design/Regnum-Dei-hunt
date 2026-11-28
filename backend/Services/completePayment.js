const crypto = require('crypto');
const supabaseServer = require('../Config/serverSupabaseConfig');
const QRCode = require('qrcode');
const { sendTicketEmail } = require('./emailService');

const completePayment = async (transaction) => {
    if (transaction.status !== 'success') {
        throw new Error('Payment was not successful');
    }

    // Must match the amount initialized in paymentController.js:
    // NGN 1,500 registration + NGN 15 processing surcharge.
    const expectedAmount = 1515 * 100;

    if (
        !Number.isFinite(expectedAmount) ||
        expectedAmount <= 0 ||
        transaction.amount !== expectedAmount ||
        transaction.currency !== 'NGN'
    ) {
        throw new Error('Payment amount or currency mismatch');
    }

    const registrationNumber = transaction.metadata?.registrationNumber;

    if (!registrationNumber || !transaction.reference) {
        throw new Error('Missing payment or registration information');
    }

    const { data: participant, error: participantError } = await supabaseServer
        .from('participants')
        .select('ticket_token, full_name, email, date_of_birth')
        .eq('registration_number', registrationNumber)
        .maybeSingle();

    if (participantError) throw participantError;
    if (!participant) throw new Error('Participant not found');

    // Reuse an existing ticket token. This is important because Paystack can
    // call the webhook before the browser's payment-verification request.
    // If the first email attempt failed, verification can now retry it.
    let ticketToken = participant.ticket_token;

    if (!ticketToken) {
        ticketToken = crypto.randomBytes(32).toString('hex');

        const { data, error } = await supabaseServer
            .from('participants')
            .update({
                payment_status: 'paid',
                payment_reference: transaction.reference,
                paid_at: transaction.paid_at || new Date().toISOString(),
                ticket_token: ticketToken,
                ticket_used: false
            })
            .eq('registration_number', registrationNumber)
            .is('ticket_token', null)
            .select('ticket_token')
            .maybeSingle();

        if (error) throw error;

        // Another webhook/request may have created the ticket first.
        if (!data) {
            const { data: latestParticipant, error: reloadError } =
                await supabaseServer
                    .from('participants')
                    .select('ticket_token')
                    .eq('registration_number', registrationNumber)
                    .maybeSingle();

            if (reloadError) throw reloadError;
            ticketToken = latestParticipant?.ticket_token;
        } else {
            ticketToken = data.ticket_token;
        }
    }

    if (!ticketToken) {
        throw new Error('Ticket token could not be created or retrieved');
    }

    const birthDate = new Date(participant.date_of_birth);
    const today = new Date();
    let age = today.getFullYear() - birthDate.getFullYear();
    const monthDifference = today.getMonth() - birthDate.getMonth();

    if (
        monthDifference < 0 ||
        (monthDifference === 0 && today.getDate() < birthDate.getDate())
    ) {
        age--;
    }

    const qrCodeDataUrl = await QRCode.toDataURL(ticketToken);

    try {
        await sendTicketEmail(
            participant.email,
            participant.full_name,
            age,
            registrationNumber,
            qrCodeDataUrl
        );

        console.log('Ticket email sent successfully:', registrationNumber);

        return {
            registrationNumber,
            ticketReady: true,
            emailSent: true
        };
    } catch (emailError) {
        console.error(
            'Ticket email sending failed:',
            registrationNumber,
            emailError
        );

        return {
            registrationNumber,
            ticketReady: true,
            emailSent: false,
            emailError: emailError.message
        };
    }
};

module.exports = completePayment;
