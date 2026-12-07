const Nimiq = require('@nimiq/core');

class Helper {

    /**
     * @param {PoolConfig} config
     * @param {Nimiq.Block} block
     * @returns {number}
     */
    static getPayableBlockReward(config, block) {
        return (1 - config.poolFee) * (Nimiq.Policy.blockRewardAt(block.height) + block.transactions.reduce((sum, tx) => sum + tx.fee, 0));
    }

    static async queryDB(connectionPool, query, ...args) {
        let result = await connectionPool.execute(query, args);
        return JSON.parse(JSON.stringify(result[0]));
    }

    // Takes a percent in the range [0, 100] and returns a percent in the range [0, 100].
    // Base is multiplied by mult for every 2 steps the percent has taken (and should also be a percent in the range [0, 100])
    // With a step of 10 and mult of 2: 0-19 = basex1, 20-39 = basex2, 40-59 = basex4, etc...
    // The final result is a linear interpolation which is then offset by offs.
    static getFeeForPercent(percent, base = 0.50, step = 20, mult = 2, offs = 0) {
        const lastMult = Math.pow(mult, Math.floor(percent / step) + 0);
        const diffMult = Math.pow(mult, Math.floor(percent / step) + 1) - lastMult;

        const start = base * lastMult;
        const inter = (percent % step) / step;
        return offs + start + (inter * base * diffMult);
    }

    static checkAdaptiveFee(caller, config) {
        if (config.adaptiveFee.enabled) {
            // getFeeForPercent requires percents in the range [0-100] but config takes them as [0-1] so all values but multiplier are multiplied by 100.
            let percentFees = Array.from({ length : 101 }, (it, i) => Helper.getFeeForPercent(i, config.adaptiveFee.baseFee * 100, config.adaptiveFee.percentStep * 100, config.adaptiveFee.multiplier, config.adaptiveFee.offset * 100));

            if (percentFees.some(it => it < 0)) {
                Nimiq.Log.e(caller, "Cannot have an adaptive fee scheme that results in a fee less than 0 at any point.");
                process.exit(0);
            }

            if (percentFees.some(it => it > 100)) {
                Nimiq.Log.e(caller, "Cannot have an adaptive fee scheme that results in a fee greater than 100 at any point.");
                process.exit(0);
            }

            if (percentFees.some(it => it == 0)) {
                Nimiq.Log.w(caller, "Your adaptive fee scheme results in a fee equal to 0 at some point.  That'd be very nice, but maybe it's a mistake in your configs?");
                Nimiq.Log.i(caller, "The above warning is just a suggestion, you don't have to change anything for your pool to work.");
            }

            if (percentFees.some(it => it == 100)) {
                Nimiq.Log.w(caller, "Your adaptive fee scheme results in a fee equal to 100 at some point.  That's not very nice, maybe it's a mistake in your configs?");
                Nimiq.Log.i(caller, "The above warning is just a suggestion, you don't have to change anything for your pool to work.");
            }
        }

        return true;
    }

    // Returns a percent in the range [0, 1] (technically unbounded on either end depending on inputs, but normal inputs should result in the given range)
    static async getFeeForBlock(config, connectionPool, consensus, blockHeight) {
        if (config.adaptiveFee.enabled) {
            const blocksConfirmedHeight = blockHeight - config.payoutConfirmations;

            // We use blockHeight as the first param and blocksConfirmedHeight as the second since:
            // We only want to count blocks from the last 24 hours from the perspective of blockHeight.
            // But we also only want to count blocks that were confirmed from the perspective of blockHeight, so we use blocksConfirmedHeight
            const percentQuery = `
            SELECT COUNT(DISTINCT height) AS poolMined, COUNT(DISTINCT height) / 1440 AS percentMined
            FROM block b JOIN payin p ON p.block = b.id
            WHERE FROM_UNIXTIME(b.datetime) >= FROM_UNIXTIME((SELECT datetime FROM block WHERE height=? AND main_chain=1)) - INTERVAL 24 HOUR AND b.main_chain=1 AND height <= ?
            `.trim();
            let percentResult = await Helper.queryDB(connectionPool, percentQuery, blockHeight, blocksConfirmedHeight);
            let percentMined = percentResult[0].percentMined * 100;

            // getFeeForPercent requires percents in the range [0-100] but config takes them as [0-1] so all values but multiplier are multiplied by 100.
            let adaptiveFee = Helper.getFeeForPercent(percentMined, config.adaptiveFee.baseFee * 100, config.adaptiveFee.percentStep * 100, config.adaptiveFee.multiplier, config.adaptiveFee.offset * 100);

            return adaptiveFee / 100;
        } else {
            return config.poolFee;
        }
    }

    /**
     * @param {PoolConfig} config
     * @param {mysql2.Pool} connectionPool
     * @param {number} userId
     * @param {number} currChainHeight
     * @param {boolean} includeVirtual
     * @returns {Promise.<number>}
     */
    static async getUserBalance(config, connectionPool, userId, currChainHeight, includeVirtual = false) {
        const query = `
            SELECT IFNULL(payin_sum, 0) - IFNULL(payout_sum, 0) AS balance
            FROM (
                (
                    SELECT user, SUM(amount) AS payin_sum
                    FROM payin p
                    INNER JOIN block b ON b.id = p.block
                    WHERE p.user = ? AND b.main_chain = true AND b.height <= ?
                ) t1
                LEFT JOIN
                (
                    SELECT user, SUM(amount) AS payout_sum
                    FROM payout
                    WHERE user = ?
                ) t2
                ON t2.user = t1.user
            )`;
        const queryHeight = includeVirtual ? currChainHeight : currChainHeight - config.payoutConfirmations;
        const queryArgs = [userId, queryHeight, userId];
        const [rows, fields] = await connectionPool.execute(query, queryArgs);
        if (rows.length === 1) {
            return rows[0].balance;
        }
        return 0;
    }

    /**
     * @param {mysql2.Pool} connectionPool
     * @param id
     * @returns {Promise.<Nimiq.Address>}
     */
    static async getUser(connectionPool, id) {
        const [rows, fields] = await connectionPool.execute('SELECT address FROM user WHERE id=?', [id]);
        return Nimiq.Address.fromBase64(rows[0].address);
    }

    /**
     * @param {mysql2.Pool} connectionPool
     * @param {Nimiq.Address} address
     * @returns {Promise.<number>}
     */
    static async getStoreUserId(connectionPool, address) {
        const [[rows, fields]] = await connectionPool.execute('CALL GetStoreUserId(?)', [address.toBase64()]);
        if (!rows || rows.length !== 1 || !rows[0].id) throw new Error('User access denied by database');
        return rows[0].id;
    }

    /**
     * @param {mysql2.Pool} connectionPool
     * @param {Nimiq.Address} address
     * @returns {Promise.<number>}
     */
    static async getUserId(connectionPool, address) {
        const [rows, fields] = await connectionPool.execute('SELECT id FROM user WHERE address=?', [address.toBase64()]);
        if (rows.length > 0) {
            return rows[0].id;
        } else {
            return -1;
        }
    }

    /**
     * @param {mysql2.Pool} connectionPool
     * @param {Nimiq.Hash} blockHash
     * @param {number} height
     * @param {number} timestamp
     * @returns {Promise.<number>}
     */
    static async getStoreBlockId(connectionPool, blockHash, height, timestamp) {
        const [[rows, fields]] = await connectionPool.execute('CALL GetStoreBlockId(?, ?, ?)', [blockHash.serialize(), height, timestamp]);
        if (!rows || rows.length !== 1 || !rows[0].id) throw new Error('Block access denied by database');
        return rows[0].id;
    }

    /**
     * @param {mysql2.Pool}  connectionPool
     * @param {Nimiq.Hash} blockHash
     * @returns {Promise.<number>}
     */
    static async getBlockId(connectionPool, blockHash) {
        const [rows, fields] = await connectionPool.execute('SELECT id FROM block WHERE hash=?', [blockHash.serialize()]);
        if (rows.length > 0) {
            return rows[0].id;
        } else {
            return -1;
        }
    }
}

module.exports = exports = Helper;
