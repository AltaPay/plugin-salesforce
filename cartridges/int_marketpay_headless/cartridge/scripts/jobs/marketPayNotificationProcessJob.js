'use strict';

var Logger = require('dw/system/Logger').getLogger('MarketPay', 'MarketPay');
var Transaction = require('dw/system/Transaction');
var Status = require('dw/system/Status');
var COHelpers = require('*/cartridge/scripts/helpers/marketPayCheckoutHelpers');
var marketPayDataHelper = require('*/cartridge/scripts/helpers/marketPayDataHelper');
var notificationHelpers = require('*/cartridge/scripts/helpers/marketPayNotificationHelpers');

/**
 * Marks a notification's processed flag within its own transaction.
 *
 * @param {dw.object.CustomObject} notification
 * @param {boolean} value
 */
function setProcessed(notification, value, error, errorMessage) {
    Transaction.wrap(function () {
        notification.custom.processed = value;
        if(error) {        
            notification.custom.error = true; 
            notification.custom.errorMessage = errorMessage;
        }
    });
}

/**
 * Job step: processes all unprocessed MarketPayWebhookNotification custom objects.
 * For each notification, retrieves the corresponding order and processes the payment.
 * Sets processed = true on success, false if the order is not found or an error occurs.
 *
 * @returns {dw.system.Status}
 */
function execute() {
    var notifications = notificationHelpers.getUnprocessedNotifications();
    var hasFailure = false;

    try {
        while (notifications.hasNext()) {
            var notification = notifications.next();
            var orderID = notification.custom.shopOrderID;
            var orderStatus = notification.custom.status;
            let order = null;
            let latestTxn = null;

            try {
                var orderXMLObject = new XML(notification.custom.webhookData);
                var transactions = orderXMLObject.Body.Transactions.Transaction;
                latestTxn = marketPayDataHelper.getLatestTransaction(transactions);
                var orderToken = marketPayDataHelper.getOrderToken(latestTxn);

                order = COHelpers.getOrder(orderID, orderToken);

                if (order != null) {
                    COHelpers.processOrder(orderStatus, order, latestTxn, orderXMLObject);
                    setProcessed(notification, true, false, null);
                } else {
                    Logger.warn('MarketPay - marketPayNotificationProcessJob - Order not found for orderID: {0}', orderID);
                    setProcessed(notification, false, true, 'Order not found for orderID: ' + orderID);
                    hasFailure = true;
                }
            } catch (e) {
                Logger.error('MarketPay - marketPayNotificationProcessJob - Error processing notification for orderID: {0}. Error: {1}', orderID, e.message);
                setProcessed(notification, noteBlockedPayment(order, latestTxn), true, 'Error processing notification for orderID: ' + orderID + '. Error: ' + e.message);
                hasFailure = true;
            }
        }
    } finally {
        notifications.close();
    }

    return hasFailure ? new Status(Status.ERROR) : new Status(Status.OK);
}

/**
 * Adds a note to the order if its payment does not cover the order total.
 *
 * @returns {boolean} whether the payment is blocked
 */
function noteBlockedPayment(order, latestTxn) {
    if (order == null || COHelpers.paymentCoversOrderTotal(order, latestTxn)) {
        return false;
    }

    try {
        Transaction.wrap(function () {
            order.addNote('MarketPay payment blocked', 'The payment does not cover the order total. Check if transaction ' + latestTxn.TransactionId.toString() + ' must be released or refunded.');
        });
    } catch (e) {
        Logger.error('MarketPay - Could not add note to order {0}: {1}', order.orderNo, e.message);
    }
    return true;
}

module.exports = {
    execute: execute
};
