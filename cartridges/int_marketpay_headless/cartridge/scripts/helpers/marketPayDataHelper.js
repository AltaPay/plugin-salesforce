'use strict';

const Site = require('dw/system/Site');
const Encoding = require('dw/crypto/Encoding');
const Bytes = require('dw/util/Bytes');
const CALLBACK_TYPE = { URL: 'URL', FUNCTION: 'FUNCTION' };
const ROUTES = {
    CALLBACK_FORM: '/marketpay/callback-form',
    SUCCESS: '/webhooks/marketpay/payment-success',
    FAILURE: '/webhooks/marketpay/payment-failed',
    REDIRECT: '/webhooks/marketpay/payment-redirect',
    NOTIFICATION: '/webhooks/marketpay/payment-notification'
};

function orderLinesDiff(orderLines, total) {
    var orderLinesTotal = 0;
    orderLines.forEach(function (orderLine) {
        var orderLinePriceWithTax =
            (orderLine.unitPrice * orderLine.quantity) + orderLine.taxAmount;
        orderLinesTotal += orderLinePriceWithTax;
    });

    return (Math.round(total * 100) - Math.round(orderLinesTotal * 100)) / 100;
}

function isMarketPayProcessor(paymentMethodId) {
    var PaymentMgr = require('dw/order/PaymentMgr');
    var pm = PaymentMgr.getPaymentMethod(paymentMethodId);
    return pm && pm.paymentProcessor && pm.paymentProcessor.ID === 'MARKETPAY';
}

/**
 * Gets the terminal mapping for the given parameters
 * 
 * @param {*} marketPayTerminalsMapping 
 * @param {*} currentLocale 
 * @param {*} currencyCode 
 * @param {*} paymentMethodId 
 * @returns 
 * terminals for the current currency, locale and paymentMethod id                    
 */
function getTerminalMapping(marketPayTerminalsMapping, currentLocale, currencyCode, paymentMethodId) {
    var currencyTerminals = marketPayTerminalsMapping.terminals[currencyCode];

    if(!currencyTerminals)
        return null;

    // Find if there's a terminal mapping for this payment method with matching locale
    var terminalMapping = null;
    for (var i = 0; i < currencyTerminals.length; i++) {
        var terminal = currencyTerminals[i];
        if (terminal.id === paymentMethodId && terminal.allowedlocales.indexOf(currentLocale) !== -1) {
            terminalMapping = terminal;
            break;
        }
    }

    return terminalMapping;
}

function getMarketPayDataForTerminalName(marketPayPaymentMethods, terminalName) {

    if (marketPayPaymentMethods && marketPayPaymentMethods.methods && marketPayPaymentMethods.methods.length > 0) {
        for (var k = 0; k < marketPayPaymentMethods.methods.length; k++) {
            var paymentMethod = marketPayPaymentMethods.methods[k];
            if (paymentMethod.metadata && paymentMethod.metadata.terminalName === terminalName) {
                return {
                    id: paymentMethod.id
                };
            }
        }
    }

    return null;
}

function getLatestPaymentInstrumentFromBasket(basket) {

    if(basket.getPaymentInstruments().length == 0)
        return null;

    var paymentInstruments = basket.getPaymentInstruments();
    var latest = paymentInstruments[0];

    for (var i = 1; i < paymentInstruments.length; i++) {
        var pi = paymentInstruments[i];
        if (pi.creationDate > latest.creationDate) {
            latest = pi;
        }
    }
    return latest;
}

function getLatestPaymentInstrumentFromOrder(order) {

    if (!order || order.getPaymentInstruments().length == 0)
        return null;

    var paymentInstruments = order.getPaymentInstruments();

    var latest = paymentInstruments[0];
    for (var i = 1; i < paymentInstruments.length; i++) {
        var pi = paymentInstruments[i];
        if (pi.creationDate > latest.creationDate) {
            latest = pi;
        }
    }
    return latest;
}

function getBasicAuthHeader(clientId, clientSecret) {
    var credentials = clientId + ':' + clientSecret;
    var credentialsBytes = new Bytes(credentials);
    var encodedCredentials = Encoding.toBase64(credentialsBytes);
    return 'Basic ' + encodedCredentials;
}

function populateOrderData(marketPayOrderData, orderId, orderTotal, currencyCode) {
    marketPayOrderData.order.orderId = orderId;
    marketPayOrderData.order.amount.value = orderTotal;
    marketPayOrderData.order.amount.currency = currencyCode;
}

function populateOrderlineItems(marketPayOrderData, productLineItems) {
    if (productLineItems && productLineItems.length > 0) {
        for (var i = 0; i < productLineItems.length; i++) {
            var lineItem = productLineItems[i];
            var qty = lineItem.getQuantityValue();
            if (qty <= 0) continue;
            
            var description = lineItem.getProductName() || '';
            if (description.length > 50) {
                description = description.substring(0, 50);
            }
            marketPayOrderData.order.orderLines.push({
                itemId: lineItem.getProductID(),
                description: description,
                quantity: qty,
                unitPrice: Math.round((lineItem.getAdjustedNetPrice().getValue() / qty) * 100) / 100,
                taxAmount: lineItem.getAdjustedTax().getValue(),
                goodsType: 'item'
            });
        }
    }
}

function populateShippingPrice(marketPayOrderData, shipment, shippingTotalGrossPrice) {
    marketPayOrderData.order.orderLines.push({
            itemId: shipment.ID,
            description: shipment.shippingMethod.displayName,
            quantity: 1,
            unitPrice: shippingTotalGrossPrice,
            taxAmount: 0,
            goodsType: 'shipment'
        });
}

function populateRoundingDiff(marketPayOrderData, totalAmount) {

    var roundingDiff = orderLinesDiff(marketPayOrderData.order.orderLines, totalAmount)

    if (roundingDiff !== 0) {
        marketPayOrderData.order.orderLines.push({
            itemId: 'comp-amount',
            description: 'Compensation Amount',
            quantity: 1,
            unitPrice: roundingDiff,
            goodsType: 'handling',
            taxAmount: 0
        });
    }
}

function getOrderLinesHash(orderLines) {
    const MessageDigest = require('dw/crypto/MessageDigest');
    const digest = new MessageDigest(MessageDigest.DIGEST_SHA_256);
    return Encoding.toHex(digest.digestBytes(new Bytes(JSON.stringify(orderLines))));
}

function populateCustomerAndAddresses(marketPayOrderData, customer, customerEmail, billingAddress, defaultShipment) {
    var shippingAddress = defaultShipment ? defaultShipment.getShippingAddress() : null;
    if (!billingAddress) {
        billingAddress = shippingAddress;
    }

    if (customer || billingAddress || shippingAddress) {
        marketPayOrderData.order.customer = {};
        // Add customer name and email
        if (customer && customer.isRegistered()) {
            var profile = customer.getProfile();
            if (profile) {
                marketPayOrderData.order.customer.firstName = profile.getFirstName() || '';
                marketPayOrderData.order.customer.lastName = profile.getLastName() || '';
                marketPayOrderData.order.customer.email = profile.getEmail() || '';
            }
        }

        // Fallback to billing address for customer info if customer is not registered
        if (!marketPayOrderData.order.customer.email && billingAddress) {
            marketPayOrderData.order.customer.firstName = billingAddress.getFirstName() || '';
            marketPayOrderData.order.customer.lastName = billingAddress.getLastName() || '';
            marketPayOrderData.order.customer.email = customerEmail || '';
        }

        // Add billing address if available
        if (billingAddress) {
            marketPayOrderData.order.customer.billingAddress = {
                street: billingAddress.getAddress1() || '',
                city: billingAddress.getCity() || '',
                country: billingAddress.getCountryCode() ? billingAddress.getCountryCode().getValue() : '',
                zipCode: billingAddress.getPostalCode() || ''
            };
        }

        // Add shipping address if available
        if (shippingAddress) {
            marketPayOrderData.order.customer.shippingAddress = {
                street: shippingAddress.getAddress1() || '',
                city: shippingAddress.getCity() || '',
                country: shippingAddress.getCountryCode() ? shippingAddress.getCountryCode().getValue() : '',
                zipCode: shippingAddress.getPostalCode() || ''
            };
        }

        var addrForCountry = billingAddress || shippingAddress;
        if (addrForCountry && addrForCountry.getCountryCode()) {
            var countryVal = addrForCountry.getCountryCode().getValue();
            if (countryVal) {
                marketPayOrderData.configuration.country = countryVal;
            }
        }
    }
}

function populateConfiguration(marketPayOrderData, isAutoCapture) {
    marketPayOrderData.configuration.autoCapture = isAutoCapture;
}

function populateTransactionInfo(marketPayOrderData, orderToken, platform) {
    marketPayOrderData.order.transactionInfo.orderToken = orderToken;
    marketPayOrderData.order.transactionInfo.platform = platform;
}

function populateCallbacks(marketPayOrderData, order) {
    var appReturnURL = getAppReturnURL(order);

    if (appReturnURL) {
        // Native App Flow — redirect to URL supplied via c_marketPayAppReturnURL
        marketPayOrderData.callbacks.redirect = appReturnURL;
    } else if (isWebBasedMobileFlow(order)) {
        // Web-based app flow — redirect to the URL specified in the Site Preference "marketPayAppURL"
        marketPayOrderData.callbacks.redirect = Site.getCurrent().getCustomPreferenceValue('marketPayAppURL');
    }
}

function getSessionDataModel() {
    const Locale = require('dw/util/Locale');
    const URLUtils = require('dw/web/URLUtils');
    var currentLocale = Locale.getLocale(request.locale);

    var orderData = {
        order: {
            orderId: '',
            amount: {
                value: 0,
                currency: ''
            },
            orderLines: [],
            customer: null,
            transactionInfo: {
                ecomPlatform: "Salesforce",
                ecomPluginName: "int_marketpay_headless",
                ecomPluginVersion: "3.1.0"
            }
        },
        callbacks: {
            formStyling: Site.getCurrent().getCustomPreferenceValue('marketPayCallbackBaseURL') + ROUTES.CALLBACK_FORM,
            success: { type: CALLBACK_TYPE.URL, value: Site.getCurrent().getCustomPreferenceValue('marketPayCallbackBaseURL') + ROUTES.SUCCESS},
            failure: { type: CALLBACK_TYPE.URL, value: Site.getCurrent().getCustomPreferenceValue('marketPayCallbackBaseURL') + ROUTES.FAILURE},
            notification: Site.getCurrent().getCustomPreferenceValue('marketPayCallbackBaseURL') + ROUTES.NOTIFICATION
        },
        configuration: {
            paymentType: "PAYMENT",            
            autoCapture: false,
            paymentDisplayType: "REDIRECT",
            country: null,
            language: currentLocale.language || Site.getCurrent().getDefaultLocale()
        }
    };

    return orderData;
}

function getFormattedDataForMarketPaySession(basket) {
    var orderData = getSessionDataModel();
    populateOrderData(orderData, basket.getUUID(), basket.getTotalGrossPrice().getValue(), basket.currencyCode);
    populateOrderlineItems(orderData, basket.getProductLineItems());
    populateShippingPrice(orderData, basket.defaultShipment, basket.getShippingTotalGrossPrice().getValue());
    populateRoundingDiff(orderData, basket.getTotalGrossPrice().getValue());
    populateCustomerAndAddresses(orderData, basket.getCustomer(), basket.getCustomerEmail(), basket.getBillingAddress(), basket.getDefaultShipment());

    return orderData;
}

function getDataForUpdateSession(order, isAutoCapture, sessionOrderLinesHash) {
    var orderData = getSessionDataModel();
    var latestPI = getLatestPaymentInstrumentFromOrder(order);
    populateOrderData(orderData, order.getOrderNo(), order.getTotalGrossPrice().getValue(), order.currencyCode);
    populateOrderlineItems(orderData, order.getProductLineItems());
    populateShippingPrice(orderData, order.defaultShipment, order.getShippingTotalGrossPrice().getValue());
    populateRoundingDiff(orderData, order.getTotalGrossPrice().getValue());
    populateCustomerAndAddresses(orderData, order.getCustomer(), order.getCustomerEmail(), order.getBillingAddress(), order.getDefaultShipment());
    populateConfiguration(orderData, isAutoCapture)
    populateTransactionInfo(orderData, order.orderToken, latestPI.custom.marketPayPlatform.value);
    populateCallbacks(orderData, order);
    orderData.isNativeFlow = isNativeFlow(order);
    // Leaving out unchanged order lines keeps the payload small for large baskets.
    if (getOrderLinesHash(orderData.order.orderLines) === sessionOrderLinesHash) {
        delete orderData.order.orderLines;
    }

    return orderData;
}

function getOnInitiatePaymentURL(selectedPaymentMethod, marketPayPaymentMethods) {
    marketPayPaymentMethods = JSON.parse(marketPayPaymentMethods);

    if (!selectedPaymentMethod || !marketPayPaymentMethods || !marketPayPaymentMethods.methods) {
        return null;
    }

    for (var i = 0; i < marketPayPaymentMethods.methods.length; i++) {
        var method = marketPayPaymentMethods.methods[i];
        if (method.id === selectedPaymentMethod) {
            return method.onInitiatePayment && method.onInitiatePayment.value ? method.onInitiatePayment.value : null;
        }
    }

    return null;
}

/**
 * Finds a Checkout API payment method by id in the payment-methods JSON stored on MarketPayData.
 *
 * @param {string} marketPayPaymentMethods - JSON string of the Checkout API payment methods
 * @param {string} methodId - Checkout API payment method id
 * @returns {Object|null} the method object, or null if not found
 */
function getMarketPayMethodById(marketPayPaymentMethods, methodId) {
    const parsed = JSON.parse(marketPayPaymentMethods || '{}');
    const matches = (parsed.methods || []).filter(function (method) {
        return method.id === methodId;
    });

    return matches[0] || null;
}

/**
 * Whether the SFCC payment method is Apple Pay.
 *
 * @param {string} paymentMethodId - SFCC payment method id of the payment instrument
 * @returns {boolean}
 */
function isApplePayMethod(paymentMethodId) {
    return paymentMethodId === 'MARKETPAY_APPLEPAY';
}

function isAutoCapture(paymentMethodID) {
    var marketPayTerminalsRaw = Site.getCurrent().getCustomPreferenceValue('marketPayTerminals');
    if (!marketPayTerminalsRaw) {
        return false;
    }

    var marketPayTerminalsMapping = typeof marketPayTerminalsRaw === 'string'
        ? JSON.parse(marketPayTerminalsRaw)
        : marketPayTerminalsRaw;

    var currentLocale = request.locale;
    var currencyCode = Site.getCurrent().getDefaultCurrency();

    var terminalMapping = getTerminalMapping(marketPayTerminalsMapping, currentLocale, currencyCode, paymentMethodID);

    return terminalMapping ? terminalMapping.autoCapture === true : false;
}

function getLatestTransaction(transactions) {
    var latestDate = '';
    var latestTransaction = null;

    for (var i = 0; i < transactions.length(); i++) {
        var value = transactions[i];
        var createdDate = value.CreatedDate.toString();
        var isLatest = (createdDate > latestDate);

        if (isLatest) {
            latestDate = createdDate;
            latestTransaction = value;
        }
    }

    return latestTransaction;
}

function getCurrentLocale() {
    const Locale = require('dw/util/Locale');
    var currentLocale = Locale.getLocale(request.locale);

    return currentLocale.language;
}

function getDefaultLocale() {
    const Locale = require('dw/util/Locale');
    var defaultLocale = Site.getCurrent().getDefaultLocale();

    return Locale.getLocale(defaultLocale).language;
}

function getOrderToken(transaction) {
    var orderToken = null;
    var paymentInfos = transaction.PaymentInfos.PaymentInfo;
    for (var pi = 0; pi < paymentInfos.length(); pi++) {
        if (String(paymentInfos[pi].attribute('name')) === 'orderToken') {
            orderToken = paymentInfos[pi].toString();
            break;
        }
    }
 
    return orderToken;
}

function isApp(order) {
    return isNativeFlow(order) || isWebBasedMobileFlow(order);
}

/**
 * A checkout is treated as Native App Flow whenever c_marketPayAppReturnURL was supplied on the
 * payment instrument (POST /payment-instruments).
 * @param {dw.order.Order} order
 * @returns {boolean}
 */
function isNativeFlow(order) {
    return !!getAppReturnURL(order);
}

function isWebBasedMobileFlow(order) {
    var latestPI = getLatestPaymentInstrumentFromOrder(order);
    return !!(latestPI && latestPI.custom && latestPI.custom.marketPayPlatform && latestPI.custom.marketPayPlatform.value === 'app');
}

/**
 * Returns the URL (c_marketPayAppReturnURL) stored on the order's latest payment instrument, if any.
 * @param {dw.order.Order} order
 * @returns {string|null}
 */
function getAppReturnURL(order) {
    var latestPI = getLatestPaymentInstrumentFromOrder(order);
    return (latestPI && latestPI.custom && latestPI.custom.marketPayAppReturnURL) || null;
}

/**
 * Validates a shopper-supplied c_marketPayAppReturnURL against the merchant-configured
 * 'marketPayAppReturnURLAllowlist' site preference.
 * @param {string} url
 * @returns {boolean}
 */
function isAllowedAppReturnURL(url) {
    if (!url) {
        return false;
    }

    var allowlistRaw = Site.getCurrent().getCustomPreferenceValue('marketPayAppReturnURLAllowlist');
    if (!allowlistRaw) {
        return false;
    }

    var allowedEntries = allowlistRaw.split(',')
        .map(function (entry) { return entry.trim().toLowerCase(); })
        .filter(function (entry) { return entry.length > 0; });

    var match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)/.exec(url);
    if (!match) {
        return false;
    }

    var scheme = match[1].toLowerCase();
    var host = match[2].toLowerCase();

    if (scheme === 'https') {
        return allowedEntries.indexOf('https://' + host) !== -1;
    }

    return allowedEntries.indexOf(scheme + '://') !== -1 || allowedEntries.indexOf(scheme + ':') !== -1;
}

module.exports = {
    getFormattedDataForMarketPaySession: getFormattedDataForMarketPaySession,
    getDataForUpdateSession: getDataForUpdateSession,
    getOrderLinesHash: getOrderLinesHash,
    getOnInitiatePaymentURL: getOnInitiatePaymentURL,
    getMarketPayMethodById: getMarketPayMethodById,
    isApplePayMethod: isApplePayMethod,
    getBasicAuthHeader: getBasicAuthHeader,
    getTerminalMapping: getTerminalMapping,
    getMarketPayDataForTerminalName: getMarketPayDataForTerminalName,
    getLatestPaymentInstrumentFromOrder: getLatestPaymentInstrumentFromOrder,
    getLatestPaymentInstrumentFromBasket: getLatestPaymentInstrumentFromBasket,
    isMarketPayProcessor: isMarketPayProcessor,
    isAutoCapture: isAutoCapture,
    getLatestTransaction: getLatestTransaction,
    getCurrentLocale: getCurrentLocale,
    getDefaultLocale: getDefaultLocale, 
    getOrderToken: getOrderToken,
    isApp: isApp,
    isNativeFlow: isNativeFlow,
    getAppReturnURL: getAppReturnURL,
    isAllowedAppReturnURL: isAllowedAppReturnURL
};
